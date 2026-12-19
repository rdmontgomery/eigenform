//! Which repository a directory belongs to, read from git's own files (no `git` process).
//!
//! Every worktree of one repository shares a common git dir, so the folder holding that
//! common dir names the repository: `<repo>/.git` for an ordinary clone, `<repo>/.bare`
//! (or `<repo>.git`'s parent) for a bare clone with linked worktrees. Tabs group by it, so
//! a repository's worktrees sit together wherever they live on disk.

use std::path::{Path, PathBuf};

/// The repository root for `cwd`: the folder holding its common git dir. `None` outside
/// a git repository or when git's files can't be read.
pub fn repo_root(cwd: &Path) -> Option<PathBuf> {
    let (holder, dot_git) = cwd
        .ancestors()
        .map(|d| (d, d.join(".git")))
        .find(|(_, g)| g.exists())?;
    if dot_git.is_dir() {
        return Some(holder.to_path_buf());
    }
    let gitdir = read_pointer(&dot_git, "gitdir:", holder)?;
    let common = match std::fs::read_to_string(gitdir.join("commondir")) {
        Ok(text) => absolute(text.trim(), &gitdir),
        Err(_) => gitdir,
    };
    let common = std::fs::canonicalize(&common).unwrap_or(common);
    common.parent().map(Path::to_path_buf)
}

/// Read a `<prefix> <path>` file and resolve the path against `base`.
fn read_pointer(file: &Path, prefix: &str, base: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(file).ok()?;
    let target = text.lines().next()?.strip_prefix(prefix)?.trim();
    (!target.is_empty()).then(|| absolute(target, base))
}

fn absolute(path: &str, base: &Path) -> PathBuf {
    let p = Path::new(path);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        base.join(p)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn real(p: &Path) -> PathBuf {
        fs::canonicalize(p).unwrap()
    }

    #[test]
    fn an_ordinary_clone_is_its_own_root_from_any_subfolder() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("tool");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(repo.join("src/lib")).unwrap();
        assert_eq!(repo_root(&repo.join("src/lib")), Some(repo.clone()));
        assert_eq!(repo_root(&repo), Some(repo));
    }

    #[test]
    fn bare_layout_worktrees_share_the_root_wherever_they_live() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("app");
        let bare = repo.join(".bare");
        fs::create_dir_all(bare.join("worktrees/feat-x")).unwrap();
        fs::create_dir_all(bare.join("worktrees/review-7")).unwrap();
        fs::write(repo.join(".git"), "gitdir: ./.bare\n").unwrap();

        let wt = repo.join("feat-x");
        fs::create_dir_all(wt.join("src")).unwrap();
        fs::write(wt.join(".git"), "gitdir: ../.bare/worktrees/feat-x\n").unwrap();
        fs::write(bare.join("worktrees/feat-x/commondir"), "../..\n").unwrap();

        let elsewhere = dir.path().join("reviews/app-7");
        fs::create_dir_all(&elsewhere).unwrap();
        fs::write(
            elsewhere.join(".git"),
            format!("gitdir: {}\n", bare.join("worktrees/review-7").display()),
        )
        .unwrap();
        fs::write(bare.join("worktrees/review-7/commondir"), "../..\n").unwrap();

        let root = real(&repo);
        assert_eq!(repo_root(&repo), Some(root.clone()));
        assert_eq!(repo_root(&wt.join("src")), Some(root.clone()));
        assert_eq!(repo_root(&elsewhere), Some(root));
    }

    #[test]
    fn outside_git_or_with_a_broken_pointer_there_is_no_root() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(repo_root(dir.path()), None);
        let broken = dir.path().join("broken");
        fs::create_dir_all(&broken).unwrap();
        fs::write(broken.join(".git"), "nonsense\n").unwrap();
        assert_eq!(repo_root(&broken), None);
    }
}
