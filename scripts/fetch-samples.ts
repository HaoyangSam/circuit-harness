import { mkdirSync, existsSync, writeFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";

/**
 * 从 GitHub 仓库拉取立创 EDA 工程（.epro2 / .epru）到 _samples/。
 *
 *   npm run fetch:samples -- YuzukiHD/YuzukiNeko
 *   npm run fetch:samples -- https://github.com/owner/repo --list
 *   npm run fetch:samples -- owner/repo --match V1.5 --max-mb 30
 *
 * 走 GitHub Blob API 而不是 raw.githubusercontent.com：后者在部分网络下会被重置。
 * 公开仓库无需登录；设置 GITHUB_TOKEN 可把限额从 60 次/小时提高到 5000。
 */
const API = "https://api.github.com";
const token = process.env.GITHUB_TOKEN;

interface TreeEntry {
  path: string;
  type: string;
  sha: string;
  size?: number;
}

interface Args {
  repo: string;
  branch?: string;
  dest?: string;
  match?: string;
  list: boolean;
  force: boolean;
  maxMb: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { repo: "", list: false, force: false, maxMb: 50 };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--list") args.list = true;
    else if (a === "--force") args.force = true;
    else if (a === "--branch") args.branch = argv[++i];
    else if (a === "--dest") args.dest = argv[++i];
    else if (a === "--match") args.match = argv[++i];
    else if (a === "--max-mb") args.maxMb = Number(argv[++i]) || 50;
    else rest.push(a);
  }

  const raw = rest[0] ?? "";
  const m = /github\.com\/([^/]+)\/([^/#?\s]+)/.exec(raw) ?? /^([^/\s]+)\/([^/\s]+)$/.exec(raw);
  if (!m) {
    console.error("用法：npm run fetch:samples -- <owner/repo | GitHub 地址> [--list] [--branch x] [--match 关键字] [--dest 目录] [--force] [--max-mb 50]");
    process.exit(1);
  }
  args.repo = `${m[1]}/${m[2].replace(/\.git$/, "")}`;
  return args;
}

async function ghJson<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "circuit-harness-fetch-samples",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
  });
  if (!res.ok) {
    const hint = res.status === 403 ? "（可能触发了匿名限额，设置 GITHUB_TOKEN 可提升到 5000 次/小时）" : "";
    throw new Error(`GitHub API ${res.status} ${res.statusText} ${hint}`);
  }
  return (await res.json()) as T;
}

function humanSize(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(n / 1024))}KB`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const [owner, name] = args.repo.split("/");

  const meta = await ghJson<{ default_branch: string; license?: { spdx_id?: string; name?: string } }>(
    `/repos/${owner}/${name}`,
  );
  const branch = args.branch ?? meta.default_branch;
  const tree = await ghJson<{ tree: TreeEntry[]; truncated?: boolean }>(
    `/repos/${owner}/${name}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
  );
  if (tree.truncated) console.warn("! 仓库文件过多，GitHub 返回的目录树被截断，结果可能不全");

  const files = tree.tree
    .filter((e) => e.type === "blob" && /\.(epro2?|epru)$/i.test(e.path))
    .filter((e) => !args.match || e.path.toLowerCase().includes(args.match.toLowerCase()))
    .sort((a, b) => a.path.localeCompare(b.path));

  const license = meta.license?.spdx_id && meta.license.spdx_id !== "NOASSERTION" ? meta.license.spdx_id : "未声明";
  console.log(`${args.repo} @ ${branch}  许可: ${license}  找到 ${files.length} 个工程文件`);
  if (/NC/i.test(license)) console.log("! 该仓库为非商业许可（NC），仅建议用于学习分析，不要并入可商用库");

  if (!files.length) {
    console.log("没有匹配的 .epro2/.epru；可用 --match 缩小或检查分支");
    return;
  }
  if (args.list) {
    for (const f of files) console.log(`  ${humanSize(f.size ?? 0).padStart(7)}  ${f.path}`);
    return;
  }

  const dest = args.dest ?? join("_samples", name);
  mkdirSync(dest, { recursive: true });
  let downloaded = 0;
  let skipped = 0;

  for (const f of files) {
    const out = join(dest, basename(f.path));
    const size = f.size ?? 0;
    if (existsSync(out) && !args.force && statSync(out).size === size) {
      console.log(`= 已存在，跳过 ${basename(f.path)}`);
      skipped++;
      continue;
    }
    if (size > args.maxMb * 1024 * 1024) {
      console.log(`! 跳过 ${basename(f.path)}（${humanSize(size)} > ${args.maxMb}MB，可用 --max-mb 调整）`);
      skipped++;
      continue;
    }

    const blob = await ghJson<{ content: string; encoding: string }>(`/repos/${owner}/${name}/git/blobs/${f.sha}`);
    if (blob.encoding !== "base64") throw new Error(`${f.path} 返回了非 base64 内容`);
    writeFileSync(out, Buffer.from(blob.content, "base64"));
    console.log(`↓ ${humanSize(size).padStart(7)}  ${f.path}  ->  ${out}`);
    downloaded++;
  }

  console.log(`\n完成：下载 ${downloaded}，跳过 ${skipped}，目录 ${dest}`);
  console.log("导入器件（PowerShell）：");
  console.log(`  $files = Get-ChildItem "${dest}\\*.epro2" | ForEach-Object { $_.FullName }; npm run import:parts -- @files`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exitCode = 1;
});
