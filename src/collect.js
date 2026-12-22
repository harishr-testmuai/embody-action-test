// Brings files the user asked for (the `artifacts` input) back from the machine.
import fs from "node:fs";
import path from "node:path";
import { shq } from "./util.js";

export const MAX_FILES = 50;
const MAX_LISTED = 5000;

/** Parses the `artifacts` input: one path or glob per line, relative to the working directory. */
export function parsePatterns(text = "") {
  const patterns = [];
  for (const raw of text.split("\n")) {
    let p = raw.trim();
    if (!p || p.startsWith("#")) continue;
    p = p.replace(/^\.\//, "");
    if (p.startsWith("/") || p.split("/").includes("..")) {
      throw new Error(`artifacts: "${p}" must be a path inside the working directory`);
    }
    patterns.push(p);
  }
  return patterns;
}

/** The part of a pattern before its first wildcard: the folder to search. */
export function globBase(pattern) {
  const fixed = [];
  for (const part of pattern.split("/")) {
    if (/[*?]/.test(part)) break;
    fixed.push(part);
  }
  return fixed.join("/") || ".";
}

/** A glob as a RegExp: `**` any folders, `*` and `?` within one name (dotfiles included). Other characters are literal. */
export function globToRegExp(pattern) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*" && pattern[i + 1] === "*") {
      i++;
      if (pattern[i + 1] === "/") {
        i++;
        re += "(?:.*/)?";
      } else {
        re += ".*";
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Paths in `listed` that match any pattern, in order, without duplicates. */
export function matchFiles(listed, patterns) {
  const regexes = patterns.map(globToRegExp);
  const seen = new Set();
  const out = [];
  for (const raw of listed) {
    const file = raw.replace(/^\.\//, "");
    if (!file || seen.has(file)) continue;
    if (regexes.some((r) => r.test(file))) {
      seen.add(file);
      out.push(file);
    }
  }
  return out;
}

/** Embody pulls at most 256 KB at once; bigger files come back in parts of this size. */
export const CHUNK_BYTES = 192 * 1024;
/** Largest single file brought back. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

/**
 * Pulls one file. If the plain pull fails because the file is too big, splits it on the
 * machine (split works on Linux and macOS), pulls the parts and joins them.
 */
export async function pullLargeFile(client, leaseId, remotePath) {
  try {
    return await client.pullFile(leaseId, remotePath);
  } catch (error) {
    const sized = await client.exec(leaseId, `wc -c < ${shq(remotePath)}`, { timeoutSeconds: 30 }).catch(() => null);
    const size = Number.parseInt(String(sized?.stdout ?? "").trim(), 10);
    if (!Number.isFinite(size) || size <= CHUNK_BYTES) throw error;
    if (size > MAX_FILE_BYTES) {
      throw new Error(`${Math.round(size / 1024 / 1024)} MB is over the ${MAX_FILE_BYTES / 1024 / 1024} MB limit`);
    }
    const split = await client.exec(
      leaseId,
      `d=$(mktemp -d) && split -b ${CHUNK_BYTES} ${shq(remotePath)} "$d/part." && echo "$d" && ls "$d"`,
      { timeoutSeconds: 60 },
    );
    const [dir, ...parts] = String(split.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
    if (!dir || !parts.length) throw error;
    try {
      const buffers = [];
      for (const part of parts.sort()) buffers.push(await client.pullFile(leaseId, `${dir}/${part}`));
      const data = Buffer.concat(buffers);
      if (data.length !== size) throw new Error(`got ${data.length} of ${size} bytes`);
      return data;
    } finally {
      await client.exec(leaseId, `rm -rf ${shq(dir)}`, { timeoutSeconds: 30 }).catch(() => {});
    }
  }
}

/**
 * The folders to search, each with how deep to look: patterns without `**` need only as many
 * levels as they have, so `*.xml` doesn't list the whole repository. null means no limit.
 */
export function searchPlan(patterns) {
  const plan = new Map();
  for (const pattern of patterns) {
    const base = globBase(pattern);
    const baseDepth = base === "." ? 0 : base.split("/").length;
    const depth = pattern.includes("**") ? null : Math.max(1, pattern.split("/").length - baseDepth);
    const known = plan.get(base);
    plan.set(base, known === undefined ? depth : known === null || depth === null ? null : Math.max(known, depth));
  }
  return plan;
}

/**
 * Finds the files matching `patterns` under `cwd` on the machine and saves them under `destDir`,
 * keeping their relative paths. A file that can't be read (too big, gone) is skipped with a warning.
 * Returns the relative paths that were saved.
 */
export async function collectFiles({ client, leaseId, cwd, patterns, destDir, log }) {
  if (!patterns.length) return [];
  const searches = [...searchPlan(patterns)].map(
    ([base, depth]) =>
      `b=${shq(base)}; if [ -f "$b" ]; then echo "$b"; elif [ -d "$b" ]; then ` +
      `find "$b" ${depth === null ? "" : `-maxdepth ${depth} `}\\( -name node_modules -o -name .git \\) -prune -o -type f -print; fi`,
  );
  const res = await client.exec(
    leaseId,
    `cd ${shq(cwd)} && { ${searches.join("; ")}; } 2>/dev/null | head -n ${MAX_LISTED + 1}`,
    { timeoutSeconds: 120 },
  );
  const listed = (res.stdout ?? "").split("\n").filter(Boolean);
  if (listed.length > MAX_LISTED) {
    log.warning(`More than ${MAX_LISTED} files under the artifacts folders; only the first ${MAX_LISTED} were checked. Use narrower paths.`);
    listed.length = MAX_LISTED;
  }
  let files = matchFiles(listed, patterns);
  if (!files.length) {
    log.warning(`No files matched artifacts: ${patterns.join(", ")}`);
    return [];
  }
  if (files.length > MAX_FILES) {
    log.warning(`${files.length} files matched; bringing back the first ${MAX_FILES}.`);
    files = files.slice(0, MAX_FILES);
  }

  const root = path.resolve(destDir);
  const saved = [];
  for (const file of files) {
    const target = path.resolve(root, file);
    if (!target.startsWith(root + path.sep)) continue; // never write outside destDir
    try {
      const data = await pullLargeFile(client, leaseId, `${cwd}/${file}`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      saved.push(file);
    } catch (error) {
      log.warning(`Could not bring back ${file}: ${error.message}`);
    }
  }
  log.info(`Brought back ${saved.length} file(s).`);
  return saved;
}
