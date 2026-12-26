const fs = require("fs");
const os = require("os");
const path = require("path");

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";

function getUserAppDataBase() {
  if (IS_WIN) {
    return process.env.APPDATA || process.env.LOCALAPPDATA || os.tmpdir();
  }
  if (IS_MAC) {
    return path.join(os.homedir(), "Library", "Application Support");
  }
  return process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
}

function findPythonInDir(dir) {
  if (!dir) return "";
  const rels = IS_WIN
    ? ["python.exe"]
    : [path.join("bin", "python3"), path.join("bin", "python"), "python3", "python"];
  for (const rel of rels) {
    const full = path.join(dir, rel);
    if (fs.existsSync(full)) return full;
  }
  return "";
}

function resolveBundledPython(rootDir = path.join(__dirname, "..")) {
  const dirs = [
    process.resourcesPath ? path.join(process.resourcesPath, "python") : "",
    path.join(rootDir, ".python-embed"),
  ];
  for (const dir of dirs) {
    const exe = findPythonInDir(dir);
    if (exe) return { exe, binDir: path.dirname(exe) };
  }
  const fallback = IS_WIN ? "python" : "python3";
  return { exe: fallback, binDir: "" };
}

function getOpencodeCliCandidates(rootDir = path.join(__dirname, "..")) {
  const binName = IS_WIN ? "opencode-cli.exe" : "opencode-cli";
  const list = [
    process.resourcesPath ? path.join(process.resourcesPath, "opencode", binName) : "",
    path.join(rootDir, ".opencode-bundle", binName),
  ];
  if (IS_WIN) {
    list.push(
      path.join(process.env.LOCALAPPDATA || "", "Programs", "OpenCode Infinite Rune", binName),
      path.join(process.env.LOCALAPPDATA || "", "Programs", "ai.opencode.desktop", binName)
    );
  } else if (IS_MAC) {
    list.push(
      path.join(getUserAppDataBase(), "EduAgent", "bin", binName),
      "/Applications/OpenCode Infinite Rune.app/Contents/MacOS/opencode-cli",
      path.join(os.homedir(), ".local", "bin", binName),
      "/usr/local/bin/opencode-cli",
      "/opt/homebrew/bin/opencode-cli"
    );
  } else {
    list.push(
      path.join(getUserAppDataBase(), "EduAgent", "bin", binName),
      path.join(os.homedir(), ".local", "bin", binName),
      "/usr/local/bin/opencode-cli"
    );
  }
  return list.filter(Boolean);
}

function getUserWireproxyCachePath() {
  const binName = IS_WIN ? "wireproxy.exe" : "wireproxy";
  return path.join(getUserAppDataBase(), "EduAgent", "bin", binName);
}

function getWireproxyCandidates(rootDir = path.join(__dirname, "..")) {
  const binName = IS_WIN ? "wireproxy.exe" : "wireproxy";
  const list = [
    process.resourcesPath ? path.join(process.resourcesPath, "opencode", binName) : "",
    process.resourcesPath ? path.join(process.resourcesPath, "bin", binName) : "",
    path.join(rootDir, ".opencode-bundle", binName),
    getUserWireproxyCachePath(),
  ];
  if (IS_WIN) {
    list.push(
      path.join(process.env.LOCALAPPDATA || "", "Programs", "OpenCode Infinite Rune", "resources", "bin", binName),
      path.join(process.env.LOCALAPPDATA || "", "Programs", "OpenCode Rune", "resources", "bin", binName)
    );
  } else if (IS_MAC) {
    list.push("/opt/homebrew/bin/wireproxy", "/usr/local/bin/wireproxy");
  }
  return list.filter(Boolean);
}

function getOpencodeServiceJsonPath() {
  const home = process.env.USERPROFILE || os.homedir() || "";
  return path.join(home, ".local", "state", "opencode", "service.json");
}

function getOpencodeDesktopPath() {
  if (IS_WIN) {
    return path.join(
      process.env.LOCALAPPDATA || "",
      "Programs",
      "OpenCode Infinite Rune",
      "opencode-desktop.exe"
    );
  }
  if (IS_MAC) {
    return "/Applications/OpenCode Infinite Rune.app";
  }
  return "";
}

module.exports = {
  IS_WIN,
  IS_MAC,
  getUserAppDataBase,
  resolveBundledPython,
  getOpencodeCliCandidates,
  getUserWireproxyCachePath,
  getWireproxyCandidates,
  getOpencodeServiceJsonPath,
  getOpencodeDesktopPath,
};
