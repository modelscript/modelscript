// SPDX-License-Identifier: AGPL-3.0-or-later
// ModelScript package registry CLI (`msx login`, `msx install`, `msx add`, `msx publish`)
// Targets https://modelscript.net/api/v1/npm and stores packages in ~/.modelscript/store (zero node_modules).
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const pkgRoot = path.resolve(import.meta.dirname, "..");
const runWasmScript = path.join(pkgRoot, "host", "run-wasm.mjs");
const msxWasmPath = path.join(pkgRoot, "dist", "msx.wasm");

const DEFAULT_REGISTRY = "https://modelscript.net/api/v1/npm";

function getMsHome() {
  return process.env.MODELSCRIPT_HOME || path.join(os.homedir(), ".modelscript");
}

function getAuthPath() {
  return path.join(getMsHome(), "auth.json");
}

function readAuth() {
  const p = getAuthPath();
  if (!fs.existsSync(p)) return {};
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return {};
  }
}

function writeAuth(data) {
  const p = getAuthPath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
}

function readNearestPackageJson(startDir) {
  const pkgPath = path.join(startDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`No package.json found in ${startDir}`);
  }
  return { pkgPath, pkg: JSON.parse(fs.readFileSync(pkgPath, "utf8")) };
}

function collectPublishFiles(rootDir, rel = "", out = []) {
  for (const ent of fs.readdirSync(path.join(rootDir, rel), { withFileTypes: true })) {
    if (ent.name === ".git" || ent.name === ".modelscript" || ent.name === "node_modules" || ent.name === "dist") {
      continue;
    }
    const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) {
      collectPublishFiles(rootDir, nextRel, out);
    } else if (ent.isFile()) {
      out.push(nextRel);
    }
  }
  return out;
}

function packTgz(rootDir) {
  const files = collectPublishFiles(rootDir);
  const chunks = [];
  for (const rel of files) {
    const data = fs.readFileSync(path.join(rootDir, rel));
    const header = Buffer.alloc(512, 0);
    const tarName = `package/${rel}`;
    const nameBytes = Buffer.from(tarName, "utf8");
    if (nameBytes.length > 100) continue;
    nameBytes.copy(header, 0);
    Buffer.from("0000644\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    Buffer.from(data.length.toString(8).padStart(11, "0") + "\0", "ascii").copy(header, 124);
    Buffer.from(
      Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, "0") + "\0",
      "ascii",
    ).copy(header, 136);
    Buffer.from("        ", "ascii").copy(header, 148);
    header[156] = 48; // '0' regular file
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);
    let csum = 0;
    for (let i = 0; i < 512; i++) csum += header[i];
    Buffer.from(csum.toString(8).padStart(6, "0") + "\0 ", "ascii").copy(header, 148);
    chunks.push(header, data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad > 0) chunks.push(Buffer.alloc(pad, 0));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

// Minimal pure-JS .tar.gz unpacker (ustar) so zero external tar binary is needed
function unpackTgz(tgzBuffer, destDir) {
  const tar = zlib.gunzipSync(tgzBuffer);
  let off = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    off += 512;
    if (header.every((b) => b === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    const sizeOct = header.subarray(124, 136).toString("utf8").replace(/\0.*$/, "").trim();
    const size = parseInt(sizeOct || "0", 8) || 0;
    const typeFlag = header[156];
    const data = tar.subarray(off, off + size);
    off += Math.ceil(size / 512) * 512;

    // Strip leading "package/" directory common in npm tarballs
    const relName = fullName.replace(/^package\//, "").replace(/^\.\//, "");
    if (!relName || relName.includes("..")) continue;
    const outPath = path.join(destDir, relName);
    if (typeFlag === 53 /* '5' dir */) {
      fs.mkdirSync(outPath, { recursive: true });
    } else if (typeFlag === 48 /* '0' */ || typeFlag === 0) {
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, data);
    }
  }
}

async function fetchPackageMeta(registry, name, token) {
  const encoded = name.startsWith("@") ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name);
  const url = `${registry.replace(/\/$/, "")}/${encoded}`;
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`Registry GET ${url} failed: ${res.status} ${res.statusText}`);
  }
  return res.json();
}

function pickVersion(meta, range) {
  const versions = Object.keys(meta.versions || {});
  if (versions.length === 0) throw new Error(`No versions published for ${meta.name}`);
  if (!range || range === "latest" || range === "*") {
    return meta["dist-tags"]?.latest || versions[versions.length - 1];
  }
  const clean = range.replace(/^[\^~>=<]+/, "");
  if (meta.versions[clean]) return clean;
  // Prefix match fallback for ^major.minor
  const major = clean.split(".")[0];
  const matches = versions.filter((v) => v.startsWith(major + "."));
  return matches[matches.length - 1] || meta["dist-tags"]?.latest || versions[versions.length - 1];
}

async function installDep(name, range, registry, token, lockPackages) {
  if (lockPackages[name]) return;
  const meta = await fetchPackageMeta(registry, name, token);
  const ver = pickVersion(meta, range);
  const verMeta = meta.versions[ver];
  const tarballUrl = verMeta?.dist?.tarball;
  if (!tarballUrl) throw new Error(`No tarball URL for ${name}@${ver}`);

  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(tarballUrl, { headers });
  if (!res.ok) throw new Error(`Failed to fetch tarball ${tarballUrl}: ${res.status}`);
  const tgzBuf = Buffer.from(await res.arrayBuffer());
  const sha256 = crypto.createHash("sha256").update(tgzBuf).digest("hex");
  const storeDir = path.join(getMsHome(), "store", sha256);

  if (!fs.existsSync(storeDir)) {
    fs.mkdirSync(storeDir, { recursive: true });
    unpackTgz(tgzBuf, storeDir);
  }

  lockPackages[name] = {
    version: ver,
    integrity: `sha256-${sha256}`,
    resolved: tarballUrl,
    path: storeDir,
  };

  for (const [depName, depRange] of Object.entries(verMeta.dependencies || {})) {
    await installDep(depName, depRange, registry, token, lockPackages);
  }
}

function linkOrBuildPackageBins(cwd, lockPackages) {
  const binDir = path.join(cwd, ".modelscript", "bin");
  for (const [pkgName, info] of Object.entries(lockPackages)) {
    const depPkgPath = path.join(info.path, "package.json");
    if (!fs.existsSync(depPkgPath)) continue;
    let depPkg;
    try {
      depPkg = JSON.parse(fs.readFileSync(depPkgPath, "utf8"));
    } catch {
      continue;
    }
    if (!depPkg.bin) continue;
    const binMap = typeof depPkg.bin === "string" ? { [pkgName.split("/").pop()]: depPkg.bin } : depPkg.bin;
    for (const [binName, relTarget] of Object.entries(binMap)) {
      const targetPath = path.resolve(info.path, relTarget);
      if (!fs.existsSync(targetPath) && depPkg.scripts?.build) {
        execFileSync(depPkg.scripts.build, { cwd: info.path, shell: true, stdio: "inherit" });
      }
      fs.mkdirSync(binDir, { recursive: true });
      const linkPath = path.join(binDir, binName);
      if (relTarget.endsWith(".ms")) {
        const outWasm = path.join(info.path, "dist", `${binName}.wasm`);
        fs.mkdirSync(path.dirname(outWasm), { recursive: true });
        execFileSync("node", [runWasmScript, msxWasmPath, targetPath, "-o", outWasm], { stdio: "inherit" });
        const shim = `#!/usr/bin/env node\nimport { execFileSync } from "node:child_process";\nexecFileSync("node", [${JSON.stringify(runWasmScript)}, ${JSON.stringify(outWasm)}, ...process.argv.slice(2)], { stdio: "inherit" });\n`;
        fs.writeFileSync(linkPath, shim, { mode: 0o755 });
      } else if (fs.existsSync(targetPath)) {
        fs.chmodSync(targetPath, 0o755);
        fs.rmSync(linkPath, { force: true });
        fs.symlinkSync(targetPath, linkPath);
      }
    }
  }
}

export async function runRegistryCli(cmd, args) {
  const cwd = process.cwd();
  const auth = readAuth();

  if (cmd === "login") {
    let token = null;
    let registry = DEFAULT_REGISTRY;
    for (const a of args) {
      if (a.startsWith("--token=")) token = a.slice(8);
      else if (a.startsWith("--registry=")) registry = a.slice(11);
    }
    if (!token) {
      console.error("Usage: msx login --token=<ms_pat_...> [--registry=https://modelscript.net/api/v1/npm]");
      process.exit(1);
    }
    auth[registry] = { token };
    writeAuth(auth);
    console.log(`Saved ModelScript credentials for ${registry} in ${getAuthPath()}`);
    return;
  }

  const { pkgPath, pkg } = readNearestPackageJson(cwd);
  const registry = pkg.registry || DEFAULT_REGISTRY;
  const token = auth[registry]?.token || process.env.MODELSCRIPT_TOKEN || null;

  if (cmd === "add") {
    const spec = args.find((a) => !a.startsWith("-"));
    if (!spec) {
      console.error("Usage: msx add <@scope/pkg[@version]>");
      process.exit(1);
    }
    const atIdx = spec.lastIndexOf("@");
    const hasVer = atIdx > 0;
    const name = hasVer ? spec.slice(0, atIdx) : spec;
    const range = hasVer ? spec.slice(atIdx + 1) : "*";
    pkg.dependencies = pkg.dependencies || {};
    pkg.dependencies[name] = range;
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    cmd = "install";
  }

  if (cmd === "install") {
    const lockPackages = {};
    for (const [depName, depRange] of Object.entries(pkg.dependencies || {})) {
      await installDep(depName, depRange, registry, token, lockPackages);
    }
    const lockDir = path.join(cwd, ".modelscript");
    fs.mkdirSync(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, "lock.json");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ lockfileVersion: 1, registry, packages: lockPackages }, null, 2) + "\n",
    );
    linkOrBuildPackageBins(cwd, lockPackages);
    console.log(
      `Installed ${Object.keys(lockPackages).length} package(s) into ${path.join(getMsHome(), "store")} (lockfile: .modelscript/lock.json, zero node_modules).`,
    );
    return;
  }

  if (cmd === "publish") {
    if (!token) {
      console.error(`Not logged in to ${registry}. Run: msx login --token=<ms_pat_...>`);
      process.exit(1);
    }
    const tgzBuf = packTgz(cwd);
    const shasum = crypto.createHash("sha1").update(tgzBuf).digest("hex");
    const integrity = "sha512-" + crypto.createHash("sha512").update(tgzBuf).digest("base64");
    const tgzName = `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`;
    console.log(`Publishing ${pkg.name}@${pkg.version} (${tgzBuf.length}B tgz) to ${registry}...`);
    console.log(`(Targets declared: ${JSON.stringify(pkg.targets || ["wasm"])})`);
    const encoded = pkg.name.startsWith("@")
      ? `@${encodeURIComponent(pkg.name.slice(1))}`
      : encodeURIComponent(pkg.name);
    const tarballUrl = `${registry.replace(/\/$/, "")}/${encoded}/-/${tgzName}`;
    const res = await fetch(`${registry.replace(/\/$/, "")}/${encoded}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        name: pkg.name,
        version: pkg.version,
        "dist-tags": { latest: pkg.version },
        versions: {
          [pkg.version]: {
            ...pkg,
            dist: { shasum, integrity, tarball: tarballUrl },
          },
        },
        _attachments: {
          [tgzName]: {
            content_type: "application/octet-stream",
            data: tgzBuf.toString("base64"),
            length: tgzBuf.length,
          },
        },
      }),
    });
    if (!res.ok) {
      throw new Error(`Publish failed: ${res.status} ${await res.text()}`);
    }
    console.log(`Published ${pkg.name}@${pkg.version}`);
  }
}
