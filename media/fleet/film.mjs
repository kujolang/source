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
const { proposals, comparison, sync, submit } = proof;
const { cos, sin } = Math;
function field(t, x0, y0, scale, col) {
  const points = proposals
    .map(({ index: i, repoIndex: r }) => {
      const a = i * 0.71 + t * 0.65,
        y = (r - 4.5) * 57,
        rad = 255 + 62 * sin(r * 0.69 + t * 0.7);
      const z = cos(a) * rad - y * 0.32,
        k = 930 / (1000 + z);
      return [
        x0 + sin(a) * rad * k * scale,
        y0 + (y + cos(a) * rad * 0.27) * k * scale,
        k * scale,
      ];
    })
    .sort((a, b) => a[2] - b[2]);
  for (const [x, y, k] of points) {
    c.globalAlpha = Math.min(1, 0.57 * k);
    box(x - 10 * k, y - 9 * k, 20 * k, 18 * k, col);
  }
  c.globalAlpha = 1;
}
function grid(x, y, gap, size, col, phase, collapse = 0) {
  for (let i = 0; i < 250; i++) {
    const r = i % 10,
      a = Math.floor(i / 10),
      q = ease((phase - i * 0.002) / 0.49),
      s = size * q;
    const X = x + (r % 5) * gap * 6 + ((a % 5) - 2) * gap * (1 - collapse),
      Y =
        y +
        Math.floor(r / 5) * gap * 6 +
        (Math.floor(a / 5) - 2) * gap * (1 - collapse);
    box(X - s / 2, Y - s / 2, s, s, col);
  }
}
async function draw(t) {
  const n = [0, 1, 2, 3, 5, 4, 6, 17, 7, 11, 12, 13, 14, 9, 10, 15, 16][
      Math.floor(t / 4)
    ],
    u = t % 4,
    p = ease(u / 0.68);
  const dark = [0, 3, 5, 7, 10, 12, 14, 15, 17].includes(n),
    f = dark ? white : ink,
    b = dark ? ink : white;
  box(0, 0, W, H, b);
  const line = (s, x, y, z, d = 0, col = f) => {
    const a = ease((u - d) / 0.57);
    c.globalAlpha = a;
    text(s, x, y + 74 * (1 - a), z, col);
    c.globalAlpha = 1;
  };
  const tag = (s, x, y, z = 49, col = f) => {
    box(x, y - z - 18, 55 + s.length * z * 0.62, z + 43, col);
    text(s, x + 25, y, z, b);
  };
  const mid = (s, x, y, z, col = f) => text(s, x, y, z, col, "center");
  const block = (title, rows) => {
    line(title, 105, 314, 133);
    rows.forEach(([key, val], i) => {
      const y = 474 + i * 127;

      line(key, 110, y, 52, 0.22 * i + 0.14);
      line(val, 775, y, 59, 0.22 * i + 0.25);
    });
  };
  if (n === 0) {
    // Parallel columns of actual proposal hashes, converging on a review queue.
    c.save();
    c.translate(1395, 520);
    c.rotate(-0.15);
    for (let j = -1; j <= 1; j++) {
      const phase = u * (1.8 + j * 0.3) + j * 0.25;
      for (let i = -5; i < 6; i++) {
        const q = i + phase - Math.floor(phase),
          y = q * 113;
        const a = proposals[(i - Math.floor(phase) + j * 41 + 252) % 250];
        const x = j * 266 - 125;
        c.globalAlpha = clamp(1.2 - Math.abs(q) * 0.19);
        const hit = Math.abs(q) < 0.52;
        box(x, y, 249, 99, f);
        if (!hit) {
          c.globalAlpha = 1;
          box(x + 2, y + 2, 245, 95, b);
          c.globalAlpha = clamp(1.2 - Math.abs(q) * 0.19);
        }
        text(a.changeId, x + 17, y + 35, 24, hit ? b : f);
        text(a.commit, x + 17, y + 79, 39, hit ? b : f);
      }
    }
    c.restore();
    box(0, 0, 910, H, b);
    line("Agents push", 101, 343, 116);
    line("in parallel.", 101, 495, 111, 0.12);
    line("Can review", 104, 707, 106, 1.34);
    if (u > 1.6) tag("keep up?", 108, 860, 103);
  } else if (n === 1) {
    c.drawImage(hero, -u * 15, 97, 2050 + u * 15, 890);
    line("Source", 104, 436, 201);
    line("The concurrent", 110, 615, 89, 0.19);
    line("push test", 110, 753, 111, 0.38);
  } else if (n === 17) {
    const saving = (100 * comparison.checksAvoided) / comparison.baselineChecks;
    line(saving + "%", 100, 481, 320);
    line("fewer checks", 110, 625, 110, 0.12);
    line("All 250 proposals landed.", 109, 845, 73, 0.44);
    for (let i = 0; i < 250; i++) {
      const k = ease((u - 0.003 * i) / 0.66);
      box(
        1110 + (i % 25) * 27,
        286 + Math.floor(i / 25) * 32,
        21 * k,
        26 * k,
        f,
      );
    }
    line("Final trees matched", 1109, 698, 54, 0.84);
  } else if (n === 15) {
    field(t, 1470, 539, 0.84 + 0.21 * p, f);
    line("Keep GitHub.", 110, 440, 121);
    line("Try Source.", 108, 619, 128, 0.19);
    tag("Start with one team.", 109, 804, 51);
  } else if (n === 2) {
    line("250 concurrent agents", 105, 251, 111);
    grid(284, 423, 53, 36, f, u);
    line("10 private repositories    /    one host", 111, 930, 52, 0.59);
  } else if (n === 3) {
    line("One file per agent", 105, 302, 134);
    for (let j = 0; j < 4; j++) {
      const a = proposals[j];
      line(
        "features/agent-" + a.index + ".txt",
        112,
        455 + j * 121,
        58,
        j * 0.16,
      );
      line(a.commit, 1022, 455 + j * 121, 57, 0.19 + j * 0.16);
      if (u > 0.45 + j * 0.16) tag(a.changeId, 1534, 455 + j * 121, 48);
    }
  } else if (n === 4) {
    line("25 proposals per repo", 106, 273, 119);
    const v = ease((u - 1.11) / 1.61);
    grid(284, 433, 54, 36 + 63 * v, f, u + 0.84, v);
    line("10 assembled candidates", 112, 920, 65, 1.94);
  } else if (n === 5 || n === 6) {
    const src = n === 6;
    line(src ? "Source" : "One by one", 107, 283, 127);
    line(
      String(src ? comparison.sourceChecks : comparison.baselineChecks),
      98,
      631,
      314,
    );
    line("checker runs", 110, 780, 83, 0.21);
    for (let i = 0; i < 250; i++) {
      let x = 919 + (i % 25) * 35,
        y = 303 + Math.floor(i / 25) * 43;
      const q = ease((u - (i % 25) * 0.026) / 0.72);
      box(x, y, 26, 32, f);
      if (src && i % 25 !== 0) box(x + 2, y + 2, 22, 28 * q, b);
    }
    if (src && u > 0.84) tag("One per repository", 924, 844, 59);
    else if (!src) line("Per-proposal baseline", 920, 836, 55, 0.3);
    line("Fixed Git-content check", 110, 920, 41);
  } else if (n === 7) {
    line("Scope of the test", 108, 299, 132);
    line("250 agents   /   10 repos", 113, 479, 70, 0.07);
    tag("PASSED", 1400, 477, 62);
    line("250 agents   /    1 repo", 113, 674, 70, 0.35);
    if (u > 0.61) tag("TIMEOUT", 1400, 672, 62);
    line("Private load test   /   independent files", 110, 878, 52, 0.72);
  } else if (n === 9) {
    c.drawImage(
      await loadImage("frames/" + Math.floor(u * 17) + ".png"),
      230,
      130,
      1380,
      776,
    );
    box(0, 128, 845, 789, b);
    line("Add Source", 101, 344, 105);
    line("alongside", 105, 474, 110, 0.12);
    line("origin.", 105, 609, 110, 0.24);
    tag('node "$CLI" sync --url "$SOURCE_URL"', 109, 851, 56);
  } else if (n === 10) {
    block("Explicit sync", [
      ["Remote", sync.remote],
      ["Branches", "main    release"],
      ["Tag", "v1"],
      ["Upstream", sync.upstream],
    ]);
  } else if (n === 11) {
    line("Agent checkout", 105, 296, 141);
    tag("git switch -c docs", 110, 483, 65);
    line("git add README.md", 111, 677, 78, 0.34);
    line('git commit -m "Document review"', 111, 850, 74, 0.68);
  } else if (n === 12) {
    line("Propose the commit", 106, 305, 129);
    line('node "$CLI" submit', 111, 526, 99, 0.14);
    line('--intent "Document review"', 111, 671, 90, 0.33);
    if (u > 1) tag("main unchanged", 110, 862, 56);
  } else if (n === 13) {
    line("One submission", 106, 304, 147);
    const entries = Object.entries(submit).slice(0, 4);
    entries.forEach(([key, val], i) => {
      const x = 110 + i * 438,
        q = ease((u - i * 0.34) / 0.69);
      box(x, 414, 376, 335 * q, f);
      if (q > 0.86) mid(val, x + 188, 644, 153, b);
      line(key, x, 857, 62, i * 0.34 + 0.24);
      if (i < 3) box(x + 376, 565, 62 * q, 7, f);
    });
  } else if (n === 14) {
    const a = proposals[0];
    block("Trace a real proposal", [
      ["Commit", a.commit],
      ["Work / session", a.workId + "  /  " + a.sessionId],
      ["Change / evidence", a.changeId + "  /  " + a.evidenceId],
      ["Promotion", "Verified candidate"],
    ]);
  } else {
    logo(c, 580, 260, 248);
    text("Kujo", 890, 465, 167);
    mid("Source", 960, 660, 96);
    mid("kujolang.ai/ecosystem/source/", 960, 790, 47);
  }
  if (n !== 16) {
    box(0, 0, W, 122, b);
    if (n === 0) box(0, 958, W, 122, b);
    text("KUJO   /   Source", 108, 80, 36, f);
    text(
      (n >= 1 && n <= 7) || n === 14 || n === 17
        ? "BENCHMARK   /   2026-11-10"
        : n === 0
          ? "PARALLEL DEVELOPMENT"
          : n >= 8 && n <= 13
            ? "LOCAL DEMO   /   EXAMPLE ORIGIN"
            : "SECONDARY REMOTE",
      1810,
      80,
      34,
      f,
      "right",
    );
    if (n && u < 0.19) box(0, 0, W * (1 - ease(u / 0.19)), H, f);
  }
}
if (process.argv.includes("preview")) {
  for (let i = 0; i < 17; i++) {
    await draw(i * 4 + 2.65);
    writeFileSync("shot" + i + ".png", canvas.toBuffer("image/png"));
  }
} else
  for (let i = 0; i < 1632; i++) {
    await draw(i / 24);
    if (!process.stdout.write(canvas.data()))
      await once(process.stdout, "drain");
  }
