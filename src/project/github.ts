/** A GitHub repository, optionally pinned to a branch/tag/commit and narrowed to one folder inside it. */
export type GitHubSource = {
  owner: string;
  repo: string;
  ref: string | null;
  subdir: string | null;
};

export const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const REF_RE = /^[A-Za-z0-9._/-]{1,200}$/;

export function isSafeRef(ref: string): boolean {
  return REF_RE.test(ref) && !ref.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

export function isRepoName(name: string): boolean {
  return REPO_RE.test(name) && name !== "." && name !== "..";
}

export function isSafeSubdir(subdir: string): boolean {
  if (!subdir || subdir.length > 500 || /[\x00-\x1f\x7f\\]/.test(subdir)) return false;
  return !subdir.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

/**
 * Accepts `https://github.com/owner/repo`, `github.com/owner/repo.git`, `git@github.com:owner/repo.git`,
 * `owner/repo`, and `.../tree/<ref>/<folder>` links. A ref that contains slashes is ambiguous in a tree link,
 * so the first segment after `tree/` is the ref and the rest is the folder.
 */
export function parseGitHubUrl(input: string): GitHubSource | null {
  let text = input.trim().replace(/[?#].*$/, "");
  let hasExplicitHost = false;
  const ssh = /^git@github\.com:(.+)$/i.exec(text);
  if (ssh) {
    text = ssh[1]!;
    hasExplicitHost = true;
  } else {
    const stripped = text.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "");
    if (stripped !== text) {
      text = stripped;
      hasExplicitHost = true;
    }
  }
  if (/^[a-z]+:\/\//i.test(text) || text.includes(":")) return null;

  const segments = text.split("/").filter(Boolean);
  if (!hasExplicitHost && segments.length !== 2) return null;
  const [owner, rawRepo, kind, ref, ...rest] = segments;
  if (!owner || !rawRepo) return null;
  const repo = rawRepo.replace(/\.git$/i, "");
  if (!OWNER_RE.test(owner) || !isRepoName(repo)) return null;

  if (kind !== "tree" || !ref) return { owner, repo, ref: null, subdir: null };
  if (!isSafeRef(ref)) return null;
  let subdir = "";
  if (rest.length > 0) {
    try {
      subdir = rest.map(decodeURIComponent).join("/");
    } catch {
      return null;
    }
    if (!isSafeSubdir(subdir)) return null;
  }
  return { owner, repo, ref, subdir: subdir || null };
}

export function describeGitHubSource(src: GitHubSource): string {
  const base = `${src.owner}/${src.repo}`;
  const at = src.ref ? `@${src.ref}` : "";
  return src.subdir ? `${base}${at}/${src.subdir}` : `${base}${at}`;
}
