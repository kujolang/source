import { createCanvas, loadImage } from "@napi-rs/canvas";
import { readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { logo } from "./brand.mjs";

const W = 1920,
  H = 1080,
  canvas = createCanvas(W, H),
  c = canvas.getContext("2d");
const hero = await loadImage("hero.webp");
const proof = JSON.parse(readFileSync("proof.json", "utf8"));
const ink = "#090909",
  white = "#fff",
  gray = "#dedede";
const clamp = (x) => Math.max(0, Math.min(1, x));
const ease = (x) => 1 - (1 - clamp(x)) ** 4;
function box(x, y, w, h, col = ink) {
  c.fillStyle = col;
  c.fillRect(x, y, w, h);
}
function text(str, x, y, size, col = ink, align = "left") {
  c.font = size + 'px "Departure Mono"';
  c.fillStyle = col;
  c.textAlign = align;
  c.fillText(String(str), x, y);
}
const { clients, recovery, finalSettings: last } = proof;
function dot(x, y, r, f, b) {
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fillStyle = f;
  c.fill();
  if (r > 15) dot(x, y, r * 0.44, b, b);
}
function track(x, y, w, h, phase, f, b) {
  for (let j = -1; j < 2; j++) {
    const pos = (a) => [x + w * a, y + j * h * Math.sin(Math.PI * a) ** 3];
    c.beginPath();
    for (let k = 0; k <= 100; k++) c.lineTo(...pos(k / 100));
    c.lineWidth = 6;
    c.strokeStyle = f;
    c.stroke();
    for (let k = 0; k < 12; k++)
      dot(...pos((k / 12 + phase + j * 0.014 + 1) % 1), k % 4 ? 5 : 18, f, b);
  }
  for (let k of [0, 1]) dot(x + w * k, y, 33, f, b);
}
function slashes(x, y, w, h, f, t) {
  c.save();
  c.beginPath();
  c.rect(x, y, w, h);
  c.clip();
  for (let i = -2; i < w / 32 + 3; i++) {
    c.beginPath();
    c.moveTo(x + i * 32 + ((t * 65) % 32), y);
    c.lineTo(x + i * 32 + ((t * 65) % 32) - h, y + h);
    c.strokeStyle = f;
    c.lineWidth = 13;
    c.stroke();
  }
  c.restore();
}
async function draw(t) {
  const n = Math.floor(t / 4),
    u = t % 4,
    p = ease(u / 0.71);
  const dark = [0, 3, 5, 7].includes(n),
    f = dark ? white : ink,
    b = dark ? ink : white;
  box(0, 0, W, H, b);
  const line = (s, x, y, z, d = 0, col = f) => {
    const a = ease((u - d) / 0.63);
    c.globalAlpha = a;
    text(s, x + (1 - a) * 118, y, z, col);
    c.globalAlpha = 1;
  };
  const tag = (s, x, y, z = 48) => {
    box(x, y - z - 18, 56 + s.length * z * 0.62, z + 43, f);
    text(s, x + 26, y, z, b);
  };
  const mid = (s, x, y, z, col = f) => text(s, x, y, z, col, "center");
  if (n === 0) {
    track(152, 544, 1616, 145 * p + 20 * Math.sin(t * 3), t * 0.26, f, b);
    line("Keep both edits.", 109, 306, 150);
    line("Even when agents collide.", 111, 910, 93, 0.69);
  } else if (n === 1) {
    c.drawImage(hero, -u * 22, 90, 2030 + 22 * u, 884);
    line("Source", 97, 475, 206);
    tag("Local Git demo", 110, 646, 60);
    line("npm run demo:contest -- --trace", 110, 786, 43, 0.47);
  } else if (n === 2 || n === 3) {
    line(n === 2 ? "Three proposals" : "Self-approval", 102, 288, 145);
    clients.forEach((agent, i) => {
      const y = 409 + i * 183;
      box(111, y - 58, 1692 * ease((u - 0.19 * i) / 0.8), 3, f);
      line(agent.label, 112, y + 56, 66, i * 0.17);
      if (n === 2) {
        line(
          agent.sessionId + "  /  " + agent.changeId,
          715,
          y + 56,
          64,
          0.17 * i + 0.18,
        );
        line(agent.head, 1320, y + 56, 72, 0.17 * i + 0.31);
        dot(641, y + 33, 20, f, b);
      } else {
        slashes(685, y + 4, 568 * ease((u - i * 0.19) / 0.73), 43, f, u);
        if (u > 0.23 + i * 0.29)
          tag("HTTP " + agent.unauthorizedApprovalStatus, 1397, y + 54, 59);
      }
    });
    if (n === 2) {
      text("SESSION / CHANGE", 712, 937, 32);
      text("GIT COMMIT", 1320, 937, 32);
    }
  } else if (n === 4) {
    box(960, 129, 960, 820, ink);
    line("theme", 111, 273, 59);
    line("settings.json", 1064, 273, 59, 0, white);
    mid(proof.before.theme, 480, 607, 202);
    line(last.theme, 1160, 607, 202, 0.5, white);
    tag("Before", 116, 856);
    line(clients[0].changeId + " accepted", 1060, 850, 74, 0.92, white);
    box(864, 482, 187, 113, gray);
    mid(">", 957, 577, 109);
  } else if (n === 5) {
    c.save();
    c.filter = "grayscale(1)";
    c.drawImage(
      await loadImage("frames/" + Math.floor(u * 24) + ".png"),
      -368,
      184,
      1200,
      675,
    );
    c.restore();
    box(0, 129, 110, 820, b);
    box(822, 129, 340, 820, b);
    line("Stale base", 952, 364, 125);
    recovery.forEach((r, i) => {
      line(
        r.originalChange + "   blocked",
        964,
        555 + i * 134,
        87,
        0.37 + i * 0.31,
      );
    });
    line("main unchanged", 971, 849, 63, 0.92);
  } else if (n === 6) {
    line("Rebase", 102, 290, 168);
    for (let i = 0; i < 2; i++) {
      const y = 465 + 258 * i,
        r = recovery[i];
      line(i ? "settings.json" : "README.md", 108, y, 74, 0.16 + i * 0.29);
      line(
        r.originalChange + "   /   " + clients[i + 1].label,
        110,
        y + 92,
        47,
        0.2 + i * 0.29,
      );
      if (!i) {
        box(870, y - 12, 416 * p, 6);
        dot(1284, y - 9, 24, f, b);
        line("Clean", 1371, y + 17, 88, 0.2);
      } else {
        slashes(870, y - 25, 420 * ease((u - 1) / 0.7), 51, f, u);
        if (u > 1.43) tag("Conflict", 1344, y + 25, 77);
      }
    }
  } else if (n === 7) {
    line("Resolve. Recheck.", 108, 290, 140);
    for (const [i, r] of recovery.entries()) {
      let y = 478 + i * 174;
      line(r.originalChange + "  >  " + r.revisedChange, 108, y, 74, 0.15 * i);
      line("tests + diff check", 680, y, 56, 0.33 + i * 0.2);
      if (u > 1.1 + i * 0.53) tag("accepted", 1450, y, 54);
    }
    track(140, 846, 1630, 63, t * 0.23, f, b);
  } else if (n === 8) {
    line("Both edits land.", 105, 309, 150);
    tag("main  /  " + proof.finalCommit, 111, 457, 52);
    line(JSON.stringify(last, null, 0), 110, 648, 87, 0.27);
    line("README.md", 110, 782, 51, 0.69);
    line(proof.docs, 110, 880, 68, 0.89);
  } else {
    logo(c, 580, 260, 248);
    text("Kujo", 890, 465, 167);
    mid("Source", 960, 660, 96);
    mid("kujolang.ai/ecosystem/source/", 960, 790, 47);
  }
  if (n < 9) {
    box(0, 0, W, 125, b);
    box(0, 959, W, 121, b);
    text("KUJO   /   Source", 108, 81, 36, f);
    text(
      [
        "PARALLEL WORK",
        "LOCAL FIXTURE",
        "SCRIPTED AGENTS",
        "REVIEW POLICY",
        "SCRIPTED MAINTAINER",
        "STALE PROPOSALS",
        "GIT CONFLICT",
        "REVISED CHANGES",
        "FINAL GIT FILES",
      ][n],
      1810,
      81,
      36,
      f,
      "right",
    );
    box(112, 1000, 1692, 2, f);
    box(111, 996, (1692 * t) / 36, 10, f);
    for (let i = 0; i <= 9; i++) dot(112 + 188 * i, 1001, 12, f, b);
    if (n && u < 0.21) box(0, 0, W * (1 - ease(u / 0.21)), H, f);
  }
}
if (process.argv.includes("preview")) {
  for (let i = 0; i < 10; i++) {
    await draw(i * 4 + 2.68);
    writeFileSync("shot" + i + ".png", canvas.toBuffer("image/png"));
  }
} else
  for (let i = 0; i < 960; i++) {
    await draw(i / 24);
    if (!process.stdout.write(canvas.data()))
      await once(process.stdout, "drain");
  }
