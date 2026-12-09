//! Rolling updates: a running daemon hands its live sessions to a new one.
//!
//! Every claude the daemon hosts is the session leader on a pty whose master the daemon
//! holds. Close the master and the kernel hangs up the session, which is why `eigenform
//! stop` ends them. So an upgrade can't restart the daemon; it has to move the masters
//! into the new process while they stay open. Unix sockets can carry open fds
//! (`SCM_RIGHTS`), and that's the whole trick:
//!
//! 1. Each daemon listens on `<state_dir>/handoff/<port>.sock` (a 0700 directory, so
//!    only this user can reach it).
//! 2. `eigenform daemon --take-over` connects and says hello.
//! 3. The old daemon stops accepting HTTP connections, freezes every pump between two
//!    reads ([`crate::host::PumpGate`]), and sends a [`Bundle`]: each pty's id, uuid,
//!    screen snapshot and turn-hook state, plus the parked outboxes. Then the fds, one
//!    per message: the listening socket first, then each pty's master in bundle order.
//! 4. The new daemon adopts them (same ids, so open tabs reattach), starts serving on
//!    the inherited listener, and acks.
//! 5. The old daemon exits without running destructors. Its sockets drop, and the
//!    browser reconnects to the new daemon on the same port.
//!
//! Until the ack the old daemon owns everything. If the new one refuses the bundle,
//! crashes, or never answers, the old one thaws its pumps and goes back to serving, so
//! a bad build costs nothing. Connections that arrive mid-hand-off wait in the
//! listener's backlog for whichever daemon accepts next.
//!
//! Not carried: plan reviews held open by an `ExitPlanMode` hook (that request dies with
//! the old daemon, and Claude Code falls back to its own prompt), a focus request
//! waiting for a window, the events ring, and ptys that already exited.
//!
//! Children are reparented to init when the old daemon exits, so the new one can't
//! `waitpid` them. It doesn't need to: EOF on the master is how a pump sees an exit,
//! and init reaps them.

use std::io::{IoSlice, IoSliceMut, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use anyhow::Context;
use nix::sys::socket::{recvmsg, sendmsg, ControlMessage, ControlMessageOwned, MsgFlags, UnixAddr};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use crate::host::{Adopted, PtyId};
use crate::turns::TurnState;
use crate::AppState;

/// The hand-off wire format. Both sides refuse a peer that speaks another one.
pub const PROTOCOL: u32 = 1;

/// How long the old daemon waits for one pump to reach its gate. A pump checks it at
/// least every `PUMP_TICK` (100 ms), so this only trips on a wedged one.
const FREEZE_TIMEOUT: Duration = Duration::from_secs(3);

/// How long the old daemon waits for the new one to adopt everything and ack.
const ACK_TIMEOUT: Duration = Duration::from_secs(30);

/// Largest frame either side will read: a bundle carries screen snapshots and parked
/// outboxes, so it can be a few MB, but never this.
const MAX_FRAME: usize = 256 << 20;

/// Where the daemon on `port` listens for a successor.
pub fn socket_path(state_dir: &Path, port: u16) -> PathBuf {
    state_dir.join("handoff").join(format!("{port}.sock"))
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Hello {
    pub protocol: u32,
    pub version: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
enum Reply {
    Refused { reason: String },
    Bundle(Bundle),
}

/// Everything the old daemon hands over besides the fds.
#[derive(Debug, Serialize, Deserialize)]
pub struct Bundle {
    pub protocol: u32,
    /// The old daemon's version, for the log.
    pub version: String,
    /// The old daemon's next pty id. The new one starts above it.
    pub next_id: PtyId,
    /// One per master fd, in the order the fds follow the listener.
    pub ptys: Vec<PtyRecord>,
    pub outbox: crate::outbox::Carried,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PtyRecord {
    pub id: PtyId,
    pub cwd: Option<PathBuf>,
    pub spawned_at: SystemTime,
    pub uuid: Option<String>,
    pub last_activity: SystemTime,
    pub last_input: SystemTime,
    pub child_pid: u32,
    pub rows: u16,
    pub cols: u16,
    /// The screen snapshot, hex: JSON has no bytes, and an array of numbers is 4x bigger.
    pub screen: String,
    /// The turn-hook token baked into this claude's `--settings`, and what its hooks
    /// have said so far.
    pub hook_token: Option<String>,
    pub turn: Option<TurnState>,
}

#[derive(Debug, Serialize, Deserialize)]
struct Ack {
    ok: bool,
    #[serde(default)]
    reason: Option<String>,
}

// ---------------------------------------------------------------------------
// The old daemon's side
// ---------------------------------------------------------------------------

/// A successor that connected and said hello, waiting for the serve loop to hand over.
pub struct Request {
    stream: UnixStream,
    hello: Hello,
}

/// Listen at `path` for a successor, forwarding each hello to `tx`. Replaces whatever
/// socket file was there: a stale one from a daemon that was killed, or the one the
/// daemon we just took over from listened on (it has exited by now).
pub fn listen(path: &Path, tx: tokio::sync::mpsc::Sender<Request>) -> std::io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)?;
    // An existing dir keeps its mode under `create`; make sure it's private.
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)?;
    std::thread::Builder::new()
        .name("handoff-listen".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let Ok(hello) = read_frame::<Hello>(&mut stream) else {
                    continue;
                };
                if tx.blocking_send(Request { stream, hello }).is_err() {
                    return; // the serve loop is gone
                }
            }
        })?;
    Ok(())
}

/// Hand every live pty and the listener (`listener_fd`) to the successor behind `req`.
/// `true` once it has acked: the caller must exit at once, without destructors (they
/// would type an EOF into every session; see `crate::Pty`). `false` if anything failed
/// before that, with every pump thawed and nothing lost.
pub fn give(state: &AppState, listener_fd: RawFd, req: Request) -> bool {
    let Request { mut stream, hello } = req;
    let refuse = |stream: &mut UnixStream, reason: String| {
        eprintln!("hand-off refused: {reason}");
        state.events.record(
            "handoff-refused",
            serde_json::json!({ "reason": reason, "to": hello.version }),
        );
        let _ = write_frame(stream, &Reply::Refused { reason });
        false
    };
    if hello.protocol != PROTOCOL {
        let reason = format!(
            "the new daemon speaks hand-off protocol {}, this one {PROTOCOL}",
            hello.protocol
        );
        return refuse(&mut stream, reason);
    }

    // Freeze every pump that's still running, all at once, then wait for each.
    let lives: Vec<_> = state
        .host
        .list_unswept()
        .into_iter()
        .filter(|l| l.exited_at().is_none())
        .collect();
    for live in &lives {
        live.gate().freeze();
    }
    let thaw = || lives.iter().for_each(|l| l.gate().thaw());
    let stuck = lives
        .iter()
        .filter(|l| !l.gate().wait_parked(FREEZE_TIMEOUT))
        .count();
    if stuck > 0 {
        thaw();
        return refuse(
            &mut stream,
            format!("{stuck} pty pump(s) didn't pause within {FREEZE_TIMEOUT:?}"),
        );
    }

    // A pty whose child exited while we froze has nothing left to hand over.
    let carried: Vec<_> = lives
        .iter()
        .filter(|l| !l.gate().is_done() && l.exited_at().is_none())
        .collect();
    let mut fds = vec![listener_fd];
    let mut ptys = Vec::with_capacity(carried.len());
    for live in &carried {
        let view = live.handoff_view();
        fds.push(view.master_fd);
        ptys.push(PtyRecord {
            id: live.id,
            cwd: live.cwd.clone(),
            spawned_at: live.spawned_at,
            uuid: view.meta.uuid,
            last_activity: view.meta.last_activity,
            last_input: view.meta.last_input,
            child_pid: view.child_pid,
            rows: view.rows,
            cols: view.cols,
            screen: hex_encode(&view.screen),
            hook_token: state.turns.token_of_pty(live.id),
            turn: state.turns.state_of(live.id),
        });
    }
    let count = ptys.len();
    let bundle = Bundle {
        protocol: PROTOCOL,
        version: crate::VERSION.to_string(),
        next_id: state.host.next_id(),
        ptys,
        outbox: state.outbox.export(),
    };

    let sent = write_frame(&mut stream, &Reply::Bundle(bundle))
        .and_then(|()| fds.iter().try_for_each(|&fd| send_fd(&stream, fd)));
    if let Err(e) = sent {
        thaw();
        eprintln!("hand-off failed while sending: {e}");
        return false;
    }

    let _ = stream.set_read_timeout(Some(ACK_TIMEOUT));
    match read_frame::<Ack>(&mut stream) {
        Ok(Ack { ok: true, .. }) => {
            eprintln!("handed {count} session(s) to v{} — exiting", hello.version);
            true
        }
        Ok(Ack { reason, .. }) => {
            thaw();
            let reason = reason.unwrap_or_else(|| "no reason given".into());
            eprintln!("hand-off declined by the new daemon: {reason}; still serving");
            state.events.record(
                "handoff-declined",
                serde_json::json!({ "reason": reason, "to": hello.version }),
            );
            false
        }
        Err(e) => {
            thaw();
            let e = if e.kind() == std::io::ErrorKind::UnexpectedEof {
                "the new daemon hung up".to_string()
            } else {
                e.to_string()
            };
            eprintln!("hand-off got no ack ({e}); still serving");
            state.events.record(
                "handoff-declined",
                serde_json::json!({ "reason": format!("no ack: {e}"), "to": hello.version }),
            );
            false
        }
    }
}

// ---------------------------------------------------------------------------
// The new daemon's side
// ---------------------------------------------------------------------------

/// What [`take`] received: the listener to serve on, and the sessions to [`install`].
pub struct Taken {
    pub listener: std::net::TcpListener,
    pub inherited: Inherited,
}

/// The bundle, its pty masters, and the connection to ack the old daemon on.
pub struct Inherited {
    pub bundle: Bundle,
    pub masters: Vec<OwnedFd>,
    conn: UnixStream,
}

/// Ask the daemon listening at `path` for its sessions.
pub fn take(path: &Path) -> anyhow::Result<Taken> {
    let mut conn = UnixStream::connect(path).with_context(|| {
        format!(
            "no daemon is accepting a hand-off at {} (not running, or a version from \
             before rolling updates: `eigenform stop && eigenform` once)",
            path.display()
        )
    })?;
    conn.set_read_timeout(Some(ACK_TIMEOUT))?;
    write_frame(
        &mut conn,
        &Hello {
            protocol: PROTOCOL,
            version: crate::VERSION.to_string(),
        },
    )?;
    let bundle = match read_frame::<Reply>(&mut conn).context("reading the hand-off")? {
        Reply::Refused { reason } => anyhow::bail!("the running daemon refused: {reason}"),
        Reply::Bundle(b) => b,
    };
    if bundle.protocol != PROTOCOL {
        anyhow::bail!(
            "the running daemon speaks hand-off protocol {}, this one {PROTOCOL}",
            bundle.protocol
        );
    }
    let listener = std::net::TcpListener::from(recv_fd(&conn).context("receiving the listener")?);
    let masters = (0..bundle.ptys.len())
        .map(|_| recv_fd(&conn))
        .collect::<std::io::Result<Vec<_>>>()
        .context("receiving the pty masters")?;
    Ok(Taken {
        listener,
        inherited: Inherited {
            bundle,
            masters,
            conn,
        },
    })
}

/// Register everything inherited with `state`: ptys under their old ids, their turn
/// hooks, the outbox. Starts the pumps, so call it right before serving. Returns the
/// connection to [`ack_and_wait`] on once serving; on failure it has already declined,
/// and the old daemon goes back to serving.
pub fn install(state: &AppState, inherited: Inherited) -> anyhow::Result<UnixStream> {
    let Inherited {
        bundle,
        masters,
        conn,
    } = inherited;
    match adopt_all(state, bundle, masters) {
        Ok(()) => Ok(conn),
        Err(e) => {
            decline(conn, &format!("{e:#}"));
            Err(e.context("adopting the running daemon's sessions"))
        }
    }
}

fn adopt_all(state: &AppState, bundle: Bundle, masters: Vec<OwnedFd>) -> anyhow::Result<()> {
    state.host.reserve_ids_below(bundle.next_id);
    let count = bundle.ptys.len();
    for (rec, master) in bundle.ptys.into_iter().zip(masters) {
        let id = rec.id;
        let screen = hex_decode(&rec.screen).context("a pty's screen isn't hex")?;
        state.host.adopt(Adopted {
            id,
            pty: crate::Pty::adopt(master, rec.child_pid),
            cwd: rec.cwd,
            spawned_at: rec.spawned_at,
            uuid: rec.uuid,
            last_activity: rec.last_activity,
            last_input: rec.last_input,
            rows: rec.rows,
            cols: rec.cols,
            screen,
        })?;
        if let Some(token) = rec.hook_token {
            state.turns.restore(id, token, rec.turn);
        }
    }
    state.outbox.import(bundle.outbox);
    state.events.record(
        "handoff-received",
        serde_json::json!({ "from": bundle.version, "ptys": count }),
    );
    eprintln!("took over {count} session(s) from v{}", bundle.version);
    Ok(())
}

/// Tell the old daemon we're serving, then wait for it to go: it exits as soon as it
/// reads this, which closes the connection. Only then is it safe to take over its
/// hand-off socket path.
pub fn ack_and_wait(mut conn: UnixStream) {
    if write_frame(
        &mut conn,
        &Ack {
            ok: true,
            reason: None,
        },
    )
    .is_err()
    {
        return;
    }
    let _ = conn.set_read_timeout(Some(Duration::from_secs(10)));
    let _ = conn.read(&mut [0u8; 1]); // EOF when the old daemon exits
}

/// Decline the hand-off: the old daemon thaws and keeps serving.
fn decline(mut conn: UnixStream, reason: &str) {
    let _ = write_frame(
        &mut conn,
        &Ack {
            ok: false,
            reason: Some(reason.to_string()),
        },
    );
}

// ---------------------------------------------------------------------------
// Wire helpers
// ---------------------------------------------------------------------------

/// A frame: 4-byte big-endian length, then that much JSON. Exact lengths matter: a
/// buffered reader could swallow the bytes the fds ride on, and lose the fds with them.
fn write_frame(stream: &mut UnixStream, value: &impl Serialize) -> std::io::Result<()> {
    let body = serde_json::to_vec(value)?;
    let len = u32::try_from(body.len())
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "frame too large"))?;
    stream.write_all(&len.to_be_bytes())?;
    stream.write_all(&body)?;
    stream.flush()
}

fn read_frame<T: DeserializeOwned>(stream: &mut UnixStream) -> std::io::Result<T> {
    let mut len = [0u8; 4];
    stream.read_exact(&mut len)?;
    let len = u32::from_be_bytes(len) as usize;
    if len > MAX_FRAME {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    let mut body = vec![0u8; len];
    stream.read_exact(&mut body)?;
    Ok(serde_json::from_slice(&body)?)
}

/// Send `fd` as the ancillary data of a one-byte message. One fd per message keeps
/// clear of the per-message fd limit (253 on Linux) and makes the receive trivial.
fn send_fd(stream: &UnixStream, fd: RawFd) -> std::io::Result<()> {
    let fds = [fd];
    sendmsg::<UnixAddr>(
        stream.as_raw_fd(),
        &[IoSlice::new(&[0])],
        &[ControlMessage::ScmRights(&fds)],
        MsgFlags::empty(),
        None,
    )?;
    Ok(())
}

fn recv_fd(stream: &UnixStream) -> std::io::Result<OwnedFd> {
    let mut byte = [0u8; 1];
    let mut iov = [IoSliceMut::new(&mut byte)];
    let mut space = nix::cmsg_space!([RawFd; 1]);
    #[cfg(any(target_os = "linux", target_os = "android"))]
    let flags = MsgFlags::MSG_CMSG_CLOEXEC;
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    let flags = MsgFlags::empty();
    let msg = recvmsg::<UnixAddr>(stream.as_raw_fd(), &mut iov, Some(&mut space), flags)?;
    let mut got = None;
    for cmsg in msg.cmsgs() {
        if let ControlMessageOwned::ScmRights(fds) = cmsg {
            for fd in fds {
                // SAFETY: the kernel just installed this fd in our table for us.
                let owned = unsafe { OwnedFd::from_raw_fd(fd) };
                got.get_or_insert(owned); // extras (none expected) close on drop
            }
        }
    }
    let fd = got.ok_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::UnexpectedEof,
            "the hand-off ended before all its fds arrived",
        )
    })?;
    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    // SAFETY: setting FD_CLOEXEC on an fd we own. Not atomic with the receive, but
    // nothing in this process forks mid-hand-off.
    unsafe {
        libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC);
    }
    Ok(fd)
}

fn hex_encode(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 0xf) as usize] as char);
    }
    out
}

fn hex_decode(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    let nibble = |c: u8| (c as char).to_digit(16).map(|d| d as u8);
    s.as_bytes()
        .chunks(2)
        .map(|p| Some(nibble(p[0])? << 4 | nibble(p[1])?))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::{LivePty, Outbound};
    use std::sync::Arc;

    #[test]
    fn hex_round_trips() {
        let bytes: Vec<u8> = (0..=255).collect();
        assert_eq!(hex_decode(&hex_encode(&bytes)).unwrap(), bytes);
        assert_eq!(hex_decode("abc"), None);
        assert_eq!(hex_decode("zz"), None);
    }

    #[test]
    fn an_fd_survives_the_trip_over_a_socket_pair() {
        let (a, b) = UnixStream::pair().unwrap();
        let (mut r, mut w) = UnixStream::pair().unwrap();
        send_fd(&a, w.as_raw_fd()).unwrap();
        let mut w2 = std::fs::File::from(recv_fd(&b).unwrap());
        w2.write_all(b"hi").unwrap();
        w.write_all(b"!").unwrap();
        let mut buf = [0u8; 3];
        r.read_exact(&mut buf).unwrap();
        assert_eq!(&buf, b"hi!");
    }

    /// A daemon's state with one `cat` running in a pty.
    fn with_cat() -> (AppState, Arc<LivePty>) {
        let (_, state) = crate::build(crate::Config::default());
        let live = state.host.spawn("cat", &[], None, (80, 24)).unwrap();
        (state, live)
    }

    /// Type `word` into `live` and wait for cat to echo it back.
    fn echoes(live: &LivePty, word: &str) -> bool {
        let (_snapshot, mut rx) = live.attach();
        live.write_input(format!("{word}\n").as_bytes()).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut out = Vec::new();
        while std::time::Instant::now() < deadline {
            match rx.try_recv() {
                Ok(Outbound::Binary(b)) => out.extend(b),
                Ok(Outbound::Text(_)) => {}
                Err(_) => std::thread::sleep(Duration::from_millis(20)),
            }
            if String::from_utf8_lossy(&out).matches(word).count() >= 2 {
                return true; // the tty's echo, then cat's
            }
        }
        false
    }

    /// Start `old` listening at `path` and handing over on the first hello.
    fn giver(
        old: AppState,
        path: &Path,
        tcp: &std::net::TcpListener,
    ) -> std::thread::JoinHandle<bool> {
        let (tx, mut rx) = tokio::sync::mpsc::channel(1);
        listen(path, tx).unwrap();
        let fd = tcp.as_raw_fd();
        std::thread::spawn(move || give(&old, fd, rx.blocking_recv().unwrap()))
    }

    #[test]
    fn a_pty_moves_to_the_successor_and_keeps_running() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("handoff").join("1.sock");
        let tcp = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (old, live) = with_cat();
        let pid = live.child_pid();
        old.turns.bind(live.id, "tok".into());
        old.turns.record(
            "tok",
            &serde_json::json!({ "hook_event_name": "UserPromptSubmit" }),
        );
        old.outbox.queue_wake("tok", "hello later".into());
        assert!(echoes(&live, "before"));
        let handing = giver(old, &path, &tcp);

        let Taken {
            listener,
            inherited,
        } = take(&path).unwrap();
        assert_eq!(listener.local_addr().unwrap(), tcp.local_addr().unwrap());
        assert_eq!(inherited.bundle.ptys.len(), 1);
        let (_, new) = crate::build(crate::Config::default());
        let conn = install(&new, inherited).unwrap();

        let adopted = new.host.get(live.id).expect("adopted under its old id");
        assert_eq!(adopted.child_pid(), pid);
        assert!(new.host.next_id() > live.id);
        assert!(
            echoes(&adopted, "after"),
            "the same cat answers the new daemon"
        );
        assert!(new.turns.state_of(live.id).unwrap().turn_open);
        assert_eq!(new.turns.pty_of("tok"), Some(live.id));
        assert_eq!(
            new.outbox.take_wakes("tok"),
            vec!["hello later".to_string()]
        );

        ack_and_wait(conn);
        assert!(handing.join().unwrap(), "the old daemon saw the ack");
        new.host.kill(live.id).unwrap();
    }

    #[test]
    fn without_an_ack_the_old_daemon_keeps_its_ptys() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("handoff").join("2.sock");
        let tcp = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (old, live) = with_cat();
        let host = Arc::clone(&old.host);
        let (_snapshot, mut rx) = live.attach();
        let handing = giver(old, &path, &tcp);

        let taken = take(&path).unwrap();
        // Written while the old pump is frozen and nobody reads: it must reach the old
        // daemon's subscribers once it thaws.
        live.write_input(b"frozen\n").unwrap();
        drop(taken); // the successor dies before acking
        assert!(!handing.join().unwrap());

        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        let mut out = Vec::new();
        while !String::from_utf8_lossy(&out).contains("frozen") {
            assert!(
                std::time::Instant::now() < deadline,
                "frozen output never arrived"
            );
            match rx.try_recv() {
                Ok(Outbound::Binary(b)) => out.extend(b),
                _ => std::thread::sleep(Duration::from_millis(20)),
            }
        }
        assert!(echoes(&live, "thawed"), "the pump runs again");
        host.kill(live.id).unwrap();
    }

    #[test]
    fn a_successor_on_another_protocol_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("handoff").join("3.sock");
        let tcp = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let (old, live) = with_cat();
        let handing = giver(old, &path, &tcp);

        let mut conn = UnixStream::connect(&path).unwrap();
        write_frame(
            &mut conn,
            &Hello {
                protocol: PROTOCOL + 1,
                version: "future".into(),
            },
        )
        .unwrap();
        let reply = read_frame::<Reply>(&mut conn).unwrap();
        assert!(matches!(reply, Reply::Refused { .. }));
        assert!(!handing.join().unwrap());
        assert!(echoes(&live, "still"));
    }
}
