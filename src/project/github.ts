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

function isRepoName(name: string): boolean {
  return REPO_RE.test(name) && name !== "." && name !== "..";
}

/**
 * Accepts `https://github.com/owner/repo`, `github.com/owner/repo.git`, `git@github.com:owner/repo.git`,
 * `owner/repo`, and `.../tree/<ref>/<folder>` links. A ref that contains slashes is ambiguous in a tree link,
 * so the first segment after `tree/` is the ref and the rest is the folder.
 */
export function parseGitHubUrl(input: string): GitHubSource | null {
  let text = input.trim().replace(/[?#].*$/, "");
  const ssh = /^git@github\.com:(.+)$/i.exec(text);
  if (ssh) text = ssh[1]!;
  else text = text.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "");
  if (/^[a-z]+:\/\//i.test(text) || text.includes(":")) return null;

  const segments = text.split("/").filter(Boolean);
  const [owner, rawRepo, kind, ref, ...rest] = segments;
  if (!owner || !rawRepo) return null;
  const repo = rawRepo.replace(/\.git$/i, "");
  if (!OWNER_RE.test(owner) || !isRepoName(repo)) return null;

  if (kind !== "tree" || !ref) return { owner, repo, ref: null, subdir: null };
  if (!isSafeRef(ref)) return null;
  const subdir = rest.join("/");
  if (subdir && !isSafeRef(subdir)) return null;
  return { owner, repo, ref, subdir: subdir || null };
}

export function describeGitHubSource(src: GitHubSource): string {
  const base = `${src.owner}/${src.repo}`;
  const at = src.ref ? `@${src.ref}` : "";
  return src.subdir ? `${base}${at}/${src.subdir}` : `${base}${at}`;
}
