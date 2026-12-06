import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, lstatSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const hasFfprobe = spawnSync("sh", ["-c", "command -v ffprobe && command -v ffmpeg"]).status === 0
const hasPwPlay = spawnSync("sh", ["-c", "command -v pw-play"]).status === 0

// A mono 16-bit WAV: `seconds` of a tone whose loudness follows `shape(t)`.
function wav(path, seconds, shape = () => 0.5, rate = 8000) {
  const samples = Math.round(seconds * rate)
  const data = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i++) {
    const t = i / rate
    data.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * t) * shape(t) * 32767), i * 2)
  }
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(data.length, 40)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, Buffer.concat([header, data]))
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "omahorn-test-"))
  const lib = join(dir, "lib")
  wav(join(lib, "root sound.wav"), 1)
  wav(join(lib, "Memes", "bruh.wav"), 0.5)
  wav(join(lib, "Memes", "deeper", "deep cut.wav"), 0.25)
  wav(join(lib, ".hidden", "secret.wav"), 0.25)
  wav(join(lib, "Quotes 'n \"stuff\"", "it's.wav"), 0.25)
  writeFileSync(join(lib, "notes.txt"), "not audio")
  return { dir, lib, env: { ...process.env, XDG_CACHE_HOME: join(dir, "cache") } }
}

function scan(folders, env) {
  const out = execFileSync(join(root, "bin/omahorn-scan"), [], { env, input: JSON.stringify(folders), encoding: "utf8" })
  return out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
}

// PATH wrappers that log argv; `fake` also logs stdin size and PIPEWIRE_PROPS.
function argvSpy(dir, { real = [], fake = [] }) {
  const bin = join(dir, "spy-bin")
  const log = join(dir, "argv.log")
  mkdirSync(bin, { recursive: true })
  for (const name of real) {
    const path = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim()
    writeFileSync(join(bin, name), `#!/bin/bash\nprintf '%s\\n' "${name} $*" >>'${log}'\nexec '${path}' "$@"\n`, { mode: 0o755 })
  }
  for (const name of fake) {
    writeFileSync(join(bin, name), `#!/bin/bash\nprintf '%s stdin=%s props=%s\\n' "${name} $*" "$(wc -c)" "\${PIPEWIRE_PROPS:-}" >>'${log}'\n`, { mode: 0o755 })
  }
  return {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    log: () => existsSync(log) ? readFileSync(log, "utf8") : ""
  }
}

test("scan: recursive folders turn first-level subfolders into categories", () => {
  const { lib, env } = fixture()
  const sounds = scan([{ path: lib, name: "Board", recursive: true }], env)
  const byFile = Object.fromEntries(sounds.map(s => [s.file, s]))
  assert.deepEqual(Object.keys(byFile).sort(), ["bruh.wav", "deep cut.wav", "it's.wav", "root sound.wav"])
  assert.equal(byFile["root sound.wav"].category, "Board")
  assert.equal(byFile["bruh.wav"].category, "Memes")
  assert.equal(byFile["deep cut.wav"].category, "Memes")
  assert.equal(byFile["it's.wav"].category, "Quotes 'n \"stuff\"")
  assert.equal(byFile["bruh.wav"].ext, "wav")
  assert.ok(byFile["bruh.wav"].size > 44)
})

test("scan: non-recursive folders list only their own files, once", () => {
  const { lib, env } = fixture()
  const sounds = scan([{ path: join(lib, "Memes") }, { path: lib, recursive: true }], env)
  const memes = sounds.filter(s => s.folder === join(lib, "Memes"))
  assert.deepEqual(memes.map(s => s.file), ["bruh.wav"])
  assert.equal(memes[0].category, "Memes")
  assert.equal(sounds.filter(s => s.file === "bruh.wav").length, 1)
})

test("scan: missing folders and ~ paths are handled", () => {
  const { env } = fixture()
  assert.deepEqual(scan([{ path: "/nonexistent/omahorn" }], env), [])
  const home = scan([{ path: "~/definitely-not-a-folder-omahorn" }], env)
  assert.deepEqual(home, [])
})

test("scan: a folder under a hidden directory still lists its sounds", () => {
  const { dir, env } = fixture()
  const hiddenLib = join(dir, ".local", "share", "sounds")
  wav(join(hiddenLib, "ping.wav"), 0.25)
  wav(join(hiddenLib, ".cache", "skip.wav"), 0.25)
  const sounds = scan([{ path: hiddenLib, recursive: true }], env)
  assert.deepEqual(sounds.map(s => s.file), ["ping.wav"])
})

test("scan: rejects input that is not a folder list", () => {
  const result = spawnSync(join(root, "bin/omahorn-scan"), [], { input: "{}", encoding: "utf8" })
  assert.equal(result.status, 2)
})

test("scan: no folder or sound path reaches a process argument", { skip: !hasFfprobe && "ffprobe not installed" }, () => {
  const { dir, lib, env } = fixture()
  const spy = argvSpy(dir, { real: ["find", "ffprobe", "jq"] })
  const sounds = scan([{ path: lib, recursive: true }], { ...spy.env, XDG_CACHE_HOME: env.XDG_CACHE_HOME })
  assert.equal(sounds.length, 4)
  assert.ok(sounds.every(s => s.duration > 0))
  assert.match(spy.log(), /ffprobe .*file:\/dev\/stdin/)
  assert.ok(!spy.log().includes(lib), spy.log())
})

test("scan: durations come from ffprobe and are cached", { skip: !hasFfprobe && "ffprobe not installed" }, () => {
  const { lib, env, dir } = fixture()
  const first = scan([{ path: lib, recursive: true }], env)
  const sound = first.find(s => s.file === "root sound.wav")
  assert.ok(Math.abs(sound.duration - 1) < 0.01)
  assert.ok(existsSync(join(dir, "cache", "omahorn", "durations.tsv")))
  const second = scan([{ path: lib, recursive: true }], env)
  assert.deepEqual(second, first)
})

test("peaks: loudness envelope follows the sound and is cached", { skip: !hasFfprobe && "ffmpeg not installed" }, () => {
  const { dir } = fixture()
  const file = join(dir, "ramp.wav")
  wav(file, 2, t => t / 2)
  const cache = join(dir, "peaks-cache")
  const items = JSON.stringify([{ id: "s1", path: file, duration: 2, key: "k1" }, { id: "gone", path: "/nope.wav", duration: 1, key: "k2" }])
  const spy = argvSpy(dir, { real: ["ffmpeg", "jq"] })
  const run = () => execFileSync(join(root, "bin/omahorn-peaks"), [cache], { env: spy.env, input: items, encoding: "utf8" }).trim().split("\n").map(l => JSON.parse(l))
  const out = run()
  assert.equal(out.length, 1)
  assert.equal(out[0].id, "s1")
  assert.equal(out[0].peaks.length, 40)
  assert.ok(out[0].peaks[0] < 10, "starts quiet")
  assert.equal(Math.max(...out[0].peaks), 100)
  assert.ok(out[0].peaks[39] > 90, "ends loud")
  assert.ok(existsSync(join(cache, "peaks", "k1.txt")))
  assert.equal(statSync(join(cache, "peaks", "k1.txt")).mode & 0o777, 0o600)
  assert.deepEqual(run(), out)
  assert.ok(spy.log().includes("ffmpeg"))
  assert.ok(!spy.log().includes(file), spy.log())
})

test("decode: converts from stdin into a copy only you can read", { skip: !hasFfprobe && "ffmpeg not installed" }, () => {
  const { dir, lib } = fixture()
  const input = join(lib, "Memes", "bruh.wav")
  const output = join(dir, "cache", "decoded", "abc.opus")
  const spy = argvSpy(dir, { real: ["ffmpeg"] })
  execFileSync(join(root, "bin/omahorn-decode"), [], { env: spy.env, input: JSON.stringify({ input, output }) })
  assert.ok(statSync(output).size > 0)
  assert.equal(statSync(output).mode & 0o777, 0o600)
  assert.ok(!spy.log().includes(input), spy.log())
})

test("play: pw-play gets the sound on stdin and its name in the environment", () => {
  const { dir, lib } = fixture()
  const file = join(lib, "Memes", "bruh.wav")
  const spy = argvSpy(dir, { fake: ["pw-play"] })
  const props = '{ node.name = "omahorn.monitor" media.name = "Bruh" }'
  execFileSync(join(root, "bin/omahorn-play"), [], { env: spy.env, input: JSON.stringify({ file, volume: "0.5000", target: "input.omahorn_mic", props }) })
  const line = spy.log().trim()
  assert.ok(line.startsWith("pw-play --volume 0.5000 --target input.omahorn_mic /dev/stdin stdin=" + statSync(file).size + " "), line)
  assert.ok(line.endsWith("props=" + props), line)
  assert.ok(!line.includes(file))
})

test("play: an offset starts partway in the sound's own channels, decoded by ffmpeg from stdin", { skip: !hasFfprobe && "ffmpeg not installed" }, () => {
  const { dir, lib } = fixture()
  const file = join(lib, "Memes", "bruh.wav")
  const spy = argvSpy(dir, { real: ["ffmpeg"] })
  const stream = join(dir, "stream.wav")
  writeFileSync(join(dir, "spy-bin", "pw-play"), `#!/bin/bash\nprintf '%s\\n' "pw-play $*" >>'${join(dir, "argv.log")}'\ncat >'${stream}'\n`, { mode: 0o755 })
  execFileSync(join(root, "bin/omahorn-play"), [], { env: spy.env, input: JSON.stringify({ file, volume: "1.0000", offset: "0.250" }) })
  assert.match(spy.log(), /^pw-play --volume 1\.0000 -$/m)
  assert.match(spy.log(), /ffmpeg .*-ss 0\.250 -i file:\/dev\/stdin/)
  assert.ok(!spy.log().includes(file), spy.log())
  // Mono stays mono, so the level does not change; the last 0.25 s of 0.5.
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=channels,sample_rate:format=duration", "-of", "json", stream], { encoding: "utf8" }))
  assert.equal(probe.streams[0].channels, 1)
  assert.equal(probe.streams[0].sample_rate, "8000")
  assert.ok(Math.abs(Number(probe.format.duration) - 0.25) < 0.01, probe.format.duration)
})

test("play: an offset into a file ffmpeg cannot decode fails", { skip: !(hasFfprobe && hasPwPlay) && "ffmpeg or pw-play not installed" }, () => {
  const { dir, lib } = fixture()
  const file = join(lib, "notes.txt")
  const result = spawnSync(join(root, "bin/omahorn-play"), [], { input: JSON.stringify({ file, offset: "0.250", target: "0" }), encoding: "utf8" })
  assert.notEqual(result.status, 0, result.stderr)
})

test("play: refuses an offset that is not plain seconds", () => {
  const { dir, lib } = fixture()
  const spy = argvSpy(dir, { fake: ["pw-play"] })
  for (const offset of ["-1", "1e3", "--help", "1;rm"]) {
    const result = spawnSync(join(root, "bin/omahorn-play"), [], { env: spy.env, input: JSON.stringify({ file: join(lib, "Memes", "bruh.wav"), offset }), encoding: "utf8" })
    assert.equal(result.status, 2, offset)
  }
  assert.equal(spy.log(), "")
})

test("play: a missing sound fails before pw-play starts", () => {
  const { dir } = fixture()
  const spy = argvSpy(dir, { fake: ["pw-play"] })
  const result = spawnSync(join(root, "bin/omahorn-play"), [], { env: spy.env, input: JSON.stringify({ file: join(dir, "gone.wav") }), encoding: "utf8" })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /No such file or directory/)
  assert.equal(spy.log(), "")
})

// A PipeWire graph with Zen recording the microphone through one mono port,
// and a fake pw-play that holds the stream open for `seconds`.
function fakeGraph(dir, { recording = true, seconds = 0.8 } = {}) {
  const spy = argvSpy(dir, { real: ["ffmpeg", "jq"] })
  const bin = join(dir, "spy-bin")
  const log = join(dir, "argv.log")
  const nodeFile = join(dir, "node")
  const graph = recording ? [
    { id: 50, type: "PipeWire:Interface:Node", info: { props: { "media.class": "Audio/Source", "node.name": "mic" } } },
    { id: 60, type: "PipeWire:Interface:Node", info: { props: { "media.class": "Stream/Input/Audio", "application.name": "Zen", "application.process.binary": "zen-bin" } } },
    { id: 61, type: "PipeWire:Interface:Port", info: { direction: "input", props: { "node.id": 60, "audio.channel": "MONO" } } },
    { id: 70, type: "PipeWire:Interface:Link", info: { "output-node-id": 50, "input-node-id": 60 } }
  ] : []
  writeFileSync(join(bin, "pw-dump"), `#!/bin/bash\ncat <<'EOF'\n${JSON.stringify(graph)}\nEOF\n`, { mode: 0o755 })
  writeFileSync(join(bin, "pw-play"), `#!/bin/bash
printf '%s stdin=%s props=%s\\n' "pw-play $*" "$(wc -c)" "$PIPEWIRE_PROPS" >>'${log}'
sed -n 's/.*node.name = "\\([^"]*\\)".*/\\1/p' <<<"$PIPEWIRE_PROPS" >'${nodeFile}'
exec sleep ${seconds}
`, { mode: 0o755 })
  writeFileSync(join(bin, "pw-link"), `#!/bin/bash
printf '%s\\n' "pw-link $*" >>'${log}'
node=$(cat '${nodeFile}' 2>/dev/null)
[[ -n $node ]] || exit 0
case $1 in
  -o) echo "  123 $node:output_MONO" ;;
  -l) echo "$node:output_MONO" ;;
esac
`, { mode: 0o755 })
  return spy
}

test("inject: links an unlinked player into each recording app, sound kept out of argv", { skip: !hasFfprobe && "ffmpeg not installed" }, () => {
  const { dir, lib } = fixture()
  const file = join(lib, "Memes", "bruh.wav")
  const spy = fakeGraph(dir)
  const result = spawnSync(join(root, "bin/omahorn-inject"), ["play"], { env: spy.env, encoding: "utf8",
    input: JSON.stringify({ file, volume: "0.5000", name: "Secret Bruh", exclude: [], offset: "0.250" }) })
  assert.equal(result.status, 0, result.stderr)
  const log = spy.log()
  assert.match(log, /^pw-play --volume 0\.5000 --target 0 - stdin=\d+ props=.*media\.name = "Secret Bruh"/m)
  assert.match(log, /^pw-link 123 61$/m)
  const argv = log.split("\n").map(line => line.split(" props=")[0]).join("\n")
  assert.ok(!argv.includes(file) && !argv.includes("Secret"), log)
})

test("inject: exits 3 when no app records a microphone", () => {
  const { dir, lib } = fixture()
  const spy = fakeGraph(dir, { recording: false })
  const result = spawnSync(join(root, "bin/omahorn-inject"), ["play"], { env: spy.env, encoding: "utf8",
    input: JSON.stringify({ file: join(lib, "Memes", "bruh.wav") }) })
  assert.equal(result.status, 3)
  assert.match(result.stderr, /no app is recording a microphone/)
  assert.doesNotMatch(spy.log(), /^pw-link \d/m)
})

test("inject: stopping mid-sound takes effect at once", async () => {
  const { dir, lib } = fixture()
  const spy = fakeGraph(dir, { seconds: 10 })
  const child = spawn(join(root, "bin/omahorn-inject"), ["play"], { env: spy.env, stdio: ["pipe", "ignore", "ignore"] })
  child.stdin.end(JSON.stringify({ file: join(lib, "Memes", "bruh.wav") }))
  const exited = new Promise(resolve => child.on("exit", code => resolve(code)))
  for (let i = 0; i < 100 && !/^pw-link -l/m.test(spy.log()); i++) await new Promise(r => setTimeout(r, 20))
  assert.match(spy.log(), /^pw-link -l/m, "reached the watch loop")
  const sent = Date.now()
  child.kill("SIGTERM")
  assert.equal(await exited, 143)
  assert.ok(Date.now() - sent < 250, `took ${Date.now() - sent} ms`)
})

test("binds: replaces whatever is at the path with a private file and loads it by path", () => {
  const { dir } = fixture()
  const spy = argvSpy(dir, { fake: ["hyprctl"] })
  const path = join(dir, "toggles", "hypr", "omahorn.lua")
  const other = join(dir, "other.txt")
  writeFileSync(other, "keep")
  mkdirSync(dirname(path), { recursive: true })
  symlinkSync(other, path)
  const content = 'pcall(hl.bind, "SUPER + F13", hl.dsp.global("omahorn:play-s1"), { description = "Omahorn: play Secret" })\n'
  const code = 'pcall(hl.unbind, "SUPER + F13")\ndofile("' + path + '")'
  const binds = request => execFileSync(join(root, "bin/omahorn-binds"), [], { env: spy.env, input: JSON.stringify(request) })
  binds({ path, content, code })
  assert.equal(readFileSync(other, "utf8"), "keep")
  assert.ok(!lstatSync(path).isSymbolicLink())
  assert.equal(readFileSync(path, "utf8"), content)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.ok(spy.log().startsWith("hyprctl eval " + code.split("\n")[0]))
  assert.ok(!spy.log().includes("Secret"))
  binds({ path, content: null, code: "" })
  assert.equal(readFileSync(path, "utf8"), content)
})
