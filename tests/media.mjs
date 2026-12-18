// Run only with disposable MatrixRTC grants, passed through stdin by live.py.
import { readFileSync } from "node:fs";
import { createHash, X509Certificate } from "node:crypto";
import { chromium } from "../.local/browser/node_modules/playwright-core/index.mjs";

const tickets = JSON.parse(readFileSync(0, "utf8"));
if (tickets.length !== 7) throw new Error("Expected 6 members and a second device");
const cert = new X509Certificate(readFileSync(".local/lab.crt"));
const pin = createHash("sha256").update(cert.publicKey.export({type: "spki", format: "der"})).digest("base64");
const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: [
    "--ignore-certificate-errors-spki-list=" + pin,
    "--autoplay-policy=no-user-gesture-required",
    "--disable-background-timer-throttling",
  ],
});
try {
  const page = await browser.newPage();
  // Load the actual loopback origin so Chrome sees the same network for page and SFU.
  // Never print WebSocket paths, query strings or exception messages containing JWTs.
  page.on("requestfailed", request => {
    const code = request.failure()?.errorText?.match(/net::ERR_[A-Z0-9_]+/u)?.[0];
    if (code) console.log("Network error", code);
  });
  page.on("websocket", socket => {
    socket.once("framereceived", () => console.log("LiveKit signalling received"));
    socket.once("socketerror", () => console.log("WebSocket failed"));
  });
  const response = await page.goto("https://mrtc.disco.test/");
  if (!response.ok()) throw new Error("SFU health endpoint returned " + response.status());
  console.log("LiveKit HTTPS ready");
  await page.evaluate(() => {
    const original = window.RTCPeerConnection;
    window.rtcStates = [];
    window.RTCPeerConnection = class extends original {
      constructor(...args) {
        super(...args);
        const changes = [];
        window.rtcStates.push(changes);
        this.addEventListener("iceconnectionstatechange", () => changes.push(this.iceConnectionState));
      }
    };
  });
  await page.addScriptTag({path: ".local/browser/livekit.js"});
  const result = await page.evaluate(async grants => {
    const sdk = window.LivekitClient ?? window.LiveKitClient;
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const rooms = [];
    let stage = "load LiveKit";
    try {
      for (const grant of grants) {
        stage = "connect participant " + (rooms.length + 1);
        const room = new sdk.Room({adaptiveStream: false, dynacast: false});
        rooms.push(room);
        await room.connect("wss://mrtc.disco.test", grant, {autoSubscribe: true});
      }
      stage = "verify simultaneous connections";
      const identities = new Set(rooms.map(r => r.localParticipant.identity));
      if (identities.size !== rooms.length) return {stage};
      const sender = rooms[0].localParticipant;
      const receivers = rooms.slice(1);
      stage = "publish synthetic audio";
      const audio = new AudioContext();
      const source = audio.createOscillator();
      const sink = audio.createMediaStreamDestination();
      source.connect(sink);
      source.start();
      await audio.resume();
      await sender.publishTrack(sink.stream.getAudioTracks()[0], {source: sdk.Track.Source.Microphone});
      stage = "publish synthetic screen";
      const canvas = document.createElement("canvas");
      canvas.width = 320;
      canvas.height = 180;
      document.body.append(canvas);
      const ctx = canvas.getContext("2d");
      let i = 0;
      const tick = setInterval(() => {
        ctx.fillStyle = "hsl(" + (i++ * 17 % 360) + " 70% 50%)";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }, 100);
      const screen = canvas.captureStream(10).getVideoTracks()[0];
      await sender.publishTrack(screen, {source: sdk.Track.Source.ScreenShare, simulcast: false});
      const samples = async room => {
        const stats = {audio: 0, video: 0};
        for (const remote of room.remoteParticipants.values()) {
          for (const pub of remote.trackPublications.values()) {
            if (!pub.track) continue;
            const report = await pub.track.getRTCStatsReport();
            for (const row of report?.values() ?? []) {
              if (row.type !== "inbound-rtp") continue;
              if (pub.source === sdk.Track.Source.Microphone) stats.audio += row.packetsReceived ?? 0;
              if (pub.source === sdk.Track.Source.ScreenShare) stats.video += row.framesDecoded ?? 0;
            }
          }
        }
        return stats;
      };
      stage = "receive audio and decode screen";
      let before;
      for (let n = 0; n < 40; ++n) {
        await sleep(500);
        before = await Promise.all(receivers.map(samples));
        if (before.every(s => s.audio >= 10 && s.video >= 3)) break;
      }
      if (!before.every(s => s.audio >= 10 && s.video >= 3)) return {stage, before};
      stage = "continue on second device after disconnecting the first";
      await rooms[1].disconnect();
      const remaining = receivers.slice(1);
      await sleep(1500);
      const continued = await samples(remaining.at(-1));
      if (continued.audio <= before.at(-1).audio || continued.video <= before.at(-1).video) {
        return {stage, before, continued};
      }
      stage = "continue audio after screen stops";
      const last = await Promise.all(remaining.map(samples));
      await sender.unpublishTrack(screen);
      clearInterval(tick);
      await sleep(1800);
      const after = await Promise.all(remaining.map(samples));
      if (!after.every((s, j) => s.audio > last[j].audio)) return {stage, before, after};
      await audio.close();
      return {passed: true, members: 6, connections: rooms.length, before, continued, after};
    } catch (e) {
      // SDK exception messages and browser console lines can contain access tokens.
      return {stage, error: e.name, code: e.code, reason: e.reason, ice: window.rtcStates};
    } finally {
      await Promise.allSettled(rooms.map(room => room.disconnect()));
    }
  }, tickets);
  console.log("LiveKit receive statistics", JSON.stringify(result));
  if (!result.passed) process.exitCode = 1;
} finally {
  await browser.close();
}
