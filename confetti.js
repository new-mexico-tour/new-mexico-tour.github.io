// Offline-first HTML5 Canvas confetti celebration engine (zero dependencies).
// Creates a pointer-events: none overlay on demand and cleans itself up after particles fade.

const COLORS = [
  "#E82127", // Tesla Red
  "#3E6AE1", // Tesla Nav Blue
  "#22D3EE", // Ice Cyan
  "#10B981", // Emerald
  "#F59E0B", // Amber
  "#A855F7", // Violet
  "#F8FAFC", // Snow White
];

let canvas = null;
let ctx = null;
let particles = [];
let rafId = null;
let lastFrameTime = 0;

function ensureCanvas() {
  if (canvas && canvas.isConnected) return;
  canvas = document.createElement("canvas");
  canvas.id = "confettiCanvas";
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText =
    "position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:1200;";
  document.body.appendChild(canvas);
  ctx = canvas.getContext("2d");
  resizeCanvas();
  window.addEventListener("resize", resizeCanvas);
}

function resizeCanvas() {
  if (!canvas || !ctx) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.floor(window.innerWidth * dpr);
  canvas.height = Math.floor(window.innerHeight * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function cleanupCanvas() {
  if (rafId !== null) {
    cancelAnimationFrame(rafId);
    rafId = null;
  }
  window.removeEventListener("resize", resizeCanvas);
  if (canvas && canvas.isConnected) {
    canvas.remove();
  }
  canvas = null;
  ctx = null;
  particles = [];
}

function makeParticle(originX, originY, { spreadDeg = 130, baseAngleDeg = -90, speedMin = 240, speedMax = 620 } = {}) {
  const angleRad = ((baseAngleDeg + (Math.random() - 0.5) * spreadDeg) * Math.PI) / 180;
  const speed = speedMin + Math.random() * (speedMax - speedMin);
  const shapes = ["rect", "circle", "diamond"];
  return {
    x: originX + (Math.random() - 0.5) * 14,
    y: originY + (Math.random() - 0.5) * 10,
    vx: Math.cos(angleRad) * speed,
    vy: Math.sin(angleRad) * speed,
    size: 5 + Math.random() * 6,
    color: COLORS[Math.floor(Math.random() * COLORS.length)],
    shape: shapes[Math.floor(Math.random() * shapes.length)],
    rot: Math.random() * Math.PI * 2,
    rotSpeed: (Math.random() - 0.5) * 12,
    tilt: Math.random() * Math.PI * 2,
    tiltSpeed: 4 + Math.random() * 8,
    age: 0,
    life: 1.45 + Math.random() * 0.9,
  };
}

function step(now) {
  if (!ctx || !canvas) return;
  const dt = Math.min(0.05, Math.max(0.008, (now - lastFrameTime) / 1000));
  lastFrameTime = now;

  const w = window.innerWidth;
  const h = window.innerHeight;
  ctx.clearRect(0, 0, w, h);

  const gravity = 820;
  const drag = Math.pow(0.985, dt * 60);
  const alive = [];

  for (const p of particles) {
    p.age += dt;
    if (p.age >= p.life || p.y > h + 40) continue;

    p.vx *= drag;
    p.vy = p.vy * drag + gravity * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.rot += p.rotSpeed * dt;
    p.tilt += p.tiltSpeed * dt;

    const fade = p.age > p.life * 0.65 ? 1 - (p.age - p.life * 0.65) / (p.life * 0.35) : 1;
    const scaleX = Math.max(0.25, Math.abs(Math.cos(p.tilt)));

    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(1, fade));
    ctx.translate(p.x, p.y);
    ctx.rotate(p.rot);
    ctx.scale(scaleX, 1);
    ctx.fillStyle = p.color;

    if (p.shape === "circle") {
      ctx.beginPath();
      ctx.arc(0, 0, p.size * 0.5, 0, Math.PI * 2);
      ctx.fill();
    } else if (p.shape === "diamond") {
      const r = p.size * 0.65;
      ctx.beginPath();
      ctx.moveTo(0, -r);
      ctx.lineTo(r * 0.8, 0);
      ctx.lineTo(0, r);
      ctx.lineTo(-r * 0.8, 0);
      ctx.closePath();
      ctx.fill();
    } else {
      ctx.fillRect(-p.size * 0.65, -p.size * 0.32, p.size * 1.3, p.size * 0.64);
    }
    ctx.restore();

    alive.push(p);
  }

  particles = alive;
  if (particles.length > 0) {
    rafId = requestAnimationFrame(step);
  } else {
    cleanupCanvas();
  }
}

export function launchConfetti({ x, y, intensity = "normal" } = {}) {
  try {
    if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
  } catch {
    // ignore matchMedia errors
  }

  ensureCanvas();
  const w = window.innerWidth;
  const h = window.innerHeight;

  if (intensity === "big") {
    // Double side cannon burst for section / bingo / 100% milestones
    for (let i = 0; i < 70; i++) {
      particles.push(
        makeParticle(w * 0.14, h * 0.72, {
          baseAngleDeg: -60,
          spreadDeg: 68,
          speedMin: 460,
          speedMax: 960,
        })
      );
      particles.push(
        makeParticle(w * 0.86, h * 0.72, {
          baseAngleDeg: -120,
          spreadDeg: 68,
          speedMin: 460,
          speedMax: 960,
        })
      );
    }
    if (typeof x === "number" && typeof y === "number") {
      for (let i = 0; i < 28; i++) {
        particles.push(makeParticle(x, y, { spreadDeg: 140, speedMin: 260, speedMax: 580 }));
      }
    }
  } else {
    const ox = typeof x === "number" ? x : w * 0.5;
    const oy = typeof y === "number" ? y : h * 0.25;
    for (let i = 0; i < 55; i++) {
      particles.push(
        makeParticle(ox, oy, {
          baseAngleDeg: -90,
          spreadDeg: 135,
          speedMin: 220,
          speedMax: 620,
        })
      );
    }
  }

  if (rafId === null) {
    lastFrameTime = performance.now();
    rafId = requestAnimationFrame(step);
  }
}
