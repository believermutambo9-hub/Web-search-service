/**
 * Apex 90 (APEX90) Dual-Engine Animated Background (`public/js/apex-animated-bg.js`)
 *
 * Engine 1 (Primary): Looping muted inline <video class="apex-bg-video"> from `/videos/apex-footballer-loop.mp4`.
 * Engine 2 (Zero-File Fallback): 60fps HiDPI HTML5 <canvas class="apex-bg-canvas"> rendering:
 *   - Perspective night-stadium pitch with moving tactical grid lines & sweeping floodlights
 *   - Floating stadium turf & light particles
 *   - Articulated human-proportioned footballer running, planting, and striking a spinning
 *     football with glowing cyan (#22d3ee) and gold (#facc15) energy trails
 *   - Subtle mouse/touch parallax depth
 *   - Automatic pause on hidden tab (`document.hidden`) and `prefers-reduced-motion` compliance
 */
(function (globalScope) {
  'use strict';

  var instances = new WeakMap();

  function clamp(v, min, max) {
    return Math.max(min, Math.min(max, v));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function smoothstep(edge0, edge1, x) {
    var t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  /**
   * Keyframe linear/eased evaluator over normalized phase `u` in [0, 1].
   * `keys` is sorted array of { t, v }.
   */
  function sampleKeyframes(keys, u) {
    if (u <= keys[0].t) return keys[0].v;
    for (var i = 0; i < keys.length - 1; i += 1) {
      var k0 = keys[i];
      var k1 = keys[i + 1];
      if (u >= k0.t && u <= k1.t) {
        var local = smoothstep(k0.t, k1.t, u);
        return lerp(k0.v, k1.v, local);
      }
    }
    return keys[keys.length - 1].v;
  }

  /**
   * Draws an anatomical, tapered limb segment between (x1, y1) and (x2, y2).
   */
  function drawTaperedLimb(ctx, x1, y1, x2, y2, r1, r2, fillStyle, rimColor) {
    var dx = x2 - x1;
    var dy = y2 - y1;
    var len = Math.hypot(dx, dy) || 1;
    var nx = -dy / len;
    var ny = dx / len;

    ctx.beginPath();
    ctx.moveTo(x1 + nx * r1, y1 + ny * r1);
    ctx.lineTo(x2 + nx * r2, y2 + ny * r2);
    ctx.arc(x2, y2, r2, Math.atan2(ny, nx), Math.atan2(-ny, -nx), false);
    ctx.lineTo(x1 - nx * r1, y1 - ny * r1);
    ctx.arc(x1, y1, r1, Math.atan2(-ny, -nx), Math.atan2(ny, nx), false);
    ctx.closePath();

    ctx.fillStyle = fillStyle;
    ctx.fill();

    if (rimColor) {
      ctx.beginPath();
      ctx.moveTo(x1 + nx * r1, y1 + ny * r1);
      ctx.lineTo(x2 + nx * r2, y2 + ny * r2);
      ctx.strokeStyle = rimColor;
      ctx.lineWidth = Math.max(1, r1 * 0.16);
      ctx.lineCap = 'round';
      ctx.stroke();
    }
  }

  function createParticles(count) {
    var list = [];
    for (var i = 0; i < count; i += 1) {
      var kindRoll = Math.random();
      list.push({
        x: Math.random(),
        y: 0.12 + Math.random() * 0.85,
        vx: -0.015 - Math.random() * 0.032,
        vy: -0.008 + Math.random() * 0.014,
        radius: 0.9 + Math.random() * 2.1,
        phase: Math.random() * Math.PI * 2,
        alpha: 0.18 + Math.random() * 0.45,
        kind: kindRoll < 0.52 ? 'cyan' : kindRoll < 0.8 ? 'gold' : 'turf',
      });
    }
    return list;
  }

  function createEngine(stageEl) {
    var videoEl = stageEl.querySelector('.apex-bg-video');
    var canvasEl = stageEl.querySelector('.apex-bg-canvas');
    var photoEl = stageEl.querySelector('.apex-bg-photo');

    if (!canvasEl) {
      canvasEl = document.createElement('canvas');
      canvasEl.className = 'apex-bg-canvas';
      canvasEl.setAttribute('aria-hidden', 'true');
      stageEl.insertBefore(canvasEl, stageEl.firstChild);
    }

    var ctx = canvasEl.getContext('2d', { alpha: true });
    if (!ctx) return null;

    var reducedMotionQuery =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-reduced-motion: reduce)')
        : null;

    var state = {
      destroyed: false,
      canvasActive: false,
      rafId: 0,
      lastTimeMs: 0,
      simTimeSec: 1.6,
      width: 0,
      height: 0,
      dpr: 1,
      targetPx: 0,
      targetPy: 0,
      px: 0,
      py: 0,
      ballAngle: 0,
      trailPoints: [],
      sparks: [],
      particles: createParticles(54),
      impactTriggeredInCycle: false,
      lastCycleIndex: -1,
      videoFallbackStarted: false,
    };

    function isReducedMotion() {
      return Boolean(reducedMotionQuery && reducedMotionQuery.matches);
    }

    function hideVideoAndPhoto() {
      if (videoEl) {
        try {
          videoEl.pause();
        } catch {
          // ignore
        }
        videoEl.style.display = 'none';
        videoEl.setAttribute('aria-hidden', 'true');
      }
      if (photoEl) {
        photoEl.style.display = 'none';
      }
    }

    function showVideoOnly() {
      state.canvasActive = false;
      stopLoop();
      canvasEl.style.display = 'none';
      if (videoEl) {
        videoEl.style.display = 'block';
      }
      if (photoEl) {
        photoEl.style.display = 'none';
      }
    }

    function resizeCanvas() {
      if (state.destroyed) return;
      var rect = stageEl.getBoundingClientRect();
      var w = Math.max(320, Math.round(rect.width || window.innerWidth || 1280));
      var h = Math.max(240, Math.round(rect.height || window.innerHeight || 720));
      var dpr = Math.min(window.devicePixelRatio || 1, 2);

      state.width = w;
      state.height = h;
      state.dpr = dpr;

      canvasEl.width = Math.round(w * dpr);
      canvasEl.height = Math.round(h * dpr);
      canvasEl.style.width = w + 'px';
      canvasEl.style.height = h + 'px';
    }

    function computePose(u) {
      // Smooth 5.2s cycle:
      // 0.00 - 0.44: Dynamic running stride approaching ball
      // 0.44 - 0.56: Plant left foot & wind back right striking leg
      // 0.56 - 0.68: Explosive volley / drive strike through the ball
      // 0.68 - 1.00: Athletic follow-through gliding back into stride

      // Forward stride travel across right-side stage (normalized offset)
      var runnerShiftX = sampleKeyframes(
        [
          { t: 0.0, v: 0.08 },
          { t: 0.42, v: -0.02 },
          { t: 0.58, v: -0.04 },
          { t: 0.72, v: -0.01 },
          { t: 1.0, v: 0.08 },
        ],
        u,
      );

      // Vertical bounce (double-frequency during run, slight plant dip before strike)
      var strideWave = Math.sin(u * Math.PI * 6);
      var runnerBobY =
        u < 0.44
          ? Math.abs(strideWave) * -0.012
          : sampleKeyframes(
              [
                { t: 0.44, v: -0.006 },
                { t: 0.53, v: 0.014 },
                { t: 0.61, v: -0.024 },
                { t: 0.76, v: -0.008 },
                { t: 1.0, v: -0.004 },
              ],
              u,
            );

      // Torso forward athletic lean (radians; negative leans left toward goal/ball flight)
      var torsoLean = sampleKeyframes(
        [
          { t: 0.0, v: -0.26 },
          { t: 0.42, v: -0.24 },
          { t: 0.53, v: -0.06 },
          { t: 0.61, v: -0.34 },
          { t: 0.78, v: -0.22 },
          { t: 1.0, v: -0.26 },
        ],
        u,
      );

      // Angles relative to vertical downward (positive = leg swings backward/right, negative = swings forward/left)
      var rightHip =
        u < 0.42
          ? Math.sin(u * Math.PI * 5.5) * 0.56
          : sampleKeyframes(
              [
                { t: 0.42, v: 0.35 },
                { t: 0.54, v: 0.88 }, // wind-up backswing
                { t: 0.60, v: -0.78 }, // explosive strike forward
                { t: 0.70, v: -0.92 }, // high follow-through
                { t: 0.86, v: -0.22 },
                { t: 1.0, v: 0.0 },
              ],
              u,
            );

      var rightKnee =
        u < 0.42
          ? clamp(Math.cos(u * Math.PI * 5.5) * 0.68 + 0.55, 0.12, 1.38)
          : sampleKeyframes(
              [
                { t: 0.42, v: 0.58 },
                { t: 0.54, v: 1.32 }, // deep knee cock before snap
                { t: 0.60, v: 0.14 }, // full whip extension at contact
                { t: 0.72, v: 0.28 },
                { t: 0.88, v: 0.52 },
                { t: 1.0, v: 0.58 },
              ],
              u,
            );

      var leftHip =
        u < 0.42
          ? -Math.sin(u * Math.PI * 5.5) * 0.56
          : sampleKeyframes(
              [
                { t: 0.42, v: -0.24 },
                { t: 0.54, v: -0.42 }, // planted support leg forward
                { t: 0.62, v: -0.18 },
                { t: 0.78, v: 0.14 },
                { t: 1.0, v: 0.0 },
              ],
              u,
            );

      var leftKnee =
        u < 0.42
          ? clamp(-Math.cos(u * Math.PI * 5.5) * 0.68 + 0.55, 0.12, 1.38)
          : sampleKeyframes(
              [
                { t: 0.42, v: 0.42 },
                { t: 0.54, v: 0.36 }, // braced plant knee
                { t: 0.62, v: 0.24 },
                { t: 0.82, v: 0.45 },
                { t: 1.0, v: 0.42 },
              ],
              u,
            );

      // Counter-balancing arms
      var leftShoulder =
        u < 0.42
          ? Math.sin(u * Math.PI * 5.5) * 0.62
          : sampleKeyframes(
              [
                { t: 0.42, v: 0.35 },
                { t: 0.54, v: -0.78 }, // counter-arm swings wide forward-left
                { t: 0.62, v: -0.58 },
                { t: 0.82, v: 0.18 },
                { t: 1.0, v: 0.0 },
              ],
              u,
            );

      var rightShoulder =
        u < 0.42
          ? -Math.sin(u * Math.PI * 5.5) * 0.62
          : sampleKeyframes(
              [
                { t: 0.42, v: -0.3 },
                { t: 0.55, v: 0.62 },
                { t: 0.64, v: 0.45 },
                { t: 0.84, v: -0.1 },
                { t: 1.0, v: 0.0 },
              ],
              u,
            );

      return {
        runnerShiftX: runnerShiftX,
        runnerBobY: runnerBobY,
        torsoLean: torsoLean,
        rightHip: rightHip,
        rightKnee: rightKnee,
        leftHip: leftHip,
        leftKnee: leftKnee,
        leftShoulder: leftShoulder,
        rightShoulder: rightShoulder,
      };
    }

    function drawBackgroundAtmosphere(w, h, tSec, px, py) {
      // 1. Night stadium backdrop gradient
      var skyGrad = ctx.createLinearGradient(0, 0, 0, h);
      skyGrad.addColorStop(0, '#050811');
      skyGrad.addColorStop(0.45, '#09111f');
      skyGrad.addColorStop(0.62, '#0c1829');
      skyGrad.addColorStop(1, '#060a13');
      ctx.fillStyle = skyGrad;
      ctx.fillRect(0, 0, w, h);

      var horizonY = h * 0.54 + py * 6;
      var vanishX = w * 0.46 + px * 14;

      // 2. Distant stadium bowl / curved stand arc
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(0, horizonY - h * 0.06);
      ctx.quadraticCurveTo(w * 0.5 + px * 8, horizonY - h * 0.22, w, horizonY - h * 0.05);
      ctx.lineTo(w, horizonY + 8);
      ctx.lineTo(0, horizonY + 8);
      ctx.closePath();
      var bowlGrad = ctx.createLinearGradient(0, horizonY - h * 0.2, 0, horizonY);
      bowlGrad.addColorStop(0, 'rgba(15, 23, 42, 0.72)');
      bowlGrad.addColorStop(1, 'rgba(9, 13, 20, 0.92)');
      ctx.fillStyle = bowlGrad;
      ctx.fill();

      // Subtle stadium tier lights along the bowl curve
      for (var i = 0; i < 28; i += 1) {
        var frac = (i + 0.5) / 28;
        var lx = frac * w;
        var curveOffset = Math.sin(frac * Math.PI) * h * 0.11;
        var ly = horizonY - h * 0.04 - curveOffset + py * 5;
        var twinkle = 0.14 + 0.12 * Math.sin(tSec * 1.4 + i * 1.9);
        ctx.fillStyle =
          i % 4 === 0
            ? 'rgba(250, 204, 21, ' + twinkle.toFixed(3) + ')'
            : 'rgba(186, 230, 253, ' + twinkle.toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(lx + px * 6, ly, 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();

      // 3. Sweeping volumetric floodlight beams
      var beams = [
        { ox: w * 0.14, oy: -h * 0.04, sweep: Math.sin(tSec * 0.35) * 0.12 + 0.35, width: w * 0.24, tint: 'cyan' },
        { ox: w * 0.22, oy: -h * 0.05, sweep: Math.cos(tSec * 0.28) * 0.1 + 0.52, width: w * 0.18, tint: 'gold' },
        { ox: w * 0.84, oy: -h * 0.04, sweep: Math.sin(tSec * 0.31 + 1.4) * -0.11 - 0.38, width: w * 0.26, tint: 'cyan' },
        { ox: w * 0.76, oy: -h * 0.05, sweep: Math.cos(tSec * 0.25 + 0.7) * -0.09 - 0.55, width: w * 0.17, tint: 'gold' },
      ];

      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      for (var b = 0; b < beams.length; b += 1) {
        var beam = beams[b];
        var bx = beam.ox + px * 10;
        var by = beam.oy + py * 4;
        var targetX = bx + Math.sin(beam.sweep) * h * 0.95;
        var targetY = h * 0.95;

        var beamGrad = ctx.createLinearGradient(bx, by, targetX, targetY);
        if (beam.tint === 'gold') {
          beamGrad.addColorStop(0, 'rgba(250, 204, 21, 0.11)');
          beamGrad.addColorStop(0.55, 'rgba(250, 204, 21, 0.032)');
          beamGrad.addColorStop(1, 'rgba(250, 204, 21, 0)');
        } else {
          beamGrad.addColorStop(0, 'rgba(34, 211, 238, 0.12)');
          beamGrad.addColorStop(0.55, 'rgba(56, 189, 248, 0.035)');
          beamGrad.addColorStop(1, 'rgba(34, 211, 238, 0)');
        }

        ctx.beginPath();
        ctx.moveTo(bx - 16, by);
        ctx.lineTo(bx + 16, by);
        ctx.lineTo(targetX + beam.width, targetY);
        ctx.lineTo(targetX - beam.width, targetY);
        ctx.closePath();
        ctx.fillStyle = beamGrad;
        ctx.fill();
      }
      ctx.restore();

      // 4. Perspective Pitch & Moving Tactical Grid Lines
      ctx.save();
      var turfGrad = ctx.createLinearGradient(0, horizonY, 0, h);
      turfGrad.addColorStop(0, 'rgba(7, 22, 28, 0.92)');
      turfGrad.addColorStop(0.45, 'rgba(8, 28, 30, 0.88)');
      turfGrad.addColorStop(1, 'rgba(5, 11, 18, 0.98)');
      ctx.fillStyle = turfGrad;
      ctx.fillRect(0, horizonY, w, h - horizonY);

      ctx.beginPath();
      ctx.rect(0, horizonY, w, h - horizonY);
      ctx.clip();

      // Scrolling mowed grass & lateral tactical depth bands
      var scrollPhase = (tSec * 0.28) % 1;
      var numDepthLines = 14;
      for (var d = 0; d < numDepthLines; d += 1) {
        var depthNorm = (d + scrollPhase) / numDepthLines;
        var persp = Math.pow(depthNorm, 2.15);
        var lineY = horizonY + persp * (h - horizonY);

        var nextNorm = (d + 0.5 + scrollPhase) / numDepthLines;
        var nextPersp = Math.pow(Math.min(1, nextNorm), 2.15);
        var nextY = horizonY + nextPersp * (h - horizonY);

        if (d % 2 === 0 && nextY > lineY) {
          ctx.fillStyle = 'rgba(16, 185, 129, 0.038)';
          ctx.fillRect(0, lineY, w, nextY - lineY);
        }

        var lineAlpha = clamp(persp * 0.24, 0.03, 0.24);
        ctx.strokeStyle =
          d % 3 === 0
            ? 'rgba(250, 204, 21, ' + (lineAlpha * 0.65).toFixed(3) + ')'
            : 'rgba(34, 211, 238, ' + lineAlpha.toFixed(3) + ')';
        ctx.lineWidth = 0.8 + persp * 1.1;
        ctx.beginPath();
        ctx.moveTo(0, lineY);
        ctx.lineTo(w, lineY);
        ctx.stroke();
      }

      // Converging longitudinal tactical grid lines
      var cols = 13;
      for (var c = -6; c <= 6; c += 1) {
        var spreadBottom = vanishX + c * (w * 0.145) + px * 26;
        var spreadTop = vanishX + c * (w * 0.022);
        var isCenter = c === 0;
        ctx.strokeStyle = isCenter
          ? 'rgba(34, 211, 238, 0.24)'
          : 'rgba(34, 211, 238, 0.11)';
        ctx.lineWidth = isCenter ? 1.5 : 1;
        ctx.beginPath();
        ctx.moveTo(spreadTop, horizonY);
        ctx.lineTo(spreadBottom, h + 10);
        ctx.stroke();
      }

      // Perspective center tactical circle
      var circleY = horizonY + (h - horizonY) * 0.36;
      var pulseScale = 1 + Math.sin(tSec * 1.2) * 0.025;
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.22)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.ellipse(
        vanishX + px * 16,
        circleY,
        Math.min(w * 0.22, 240) * pulseScale,
        Math.min(h * 0.08, 66) * pulseScale,
        0,
        0,
        Math.PI * 2,
      );
      ctx.stroke();

      // Horizon cyan glow line
      var horizonGlow = ctx.createLinearGradient(0, horizonY - 2, 0, horizonY + 8);
      horizonGlow.addColorStop(0, 'rgba(34, 211, 238, 0)');
      horizonGlow.addColorStop(0.45, 'rgba(34, 211, 238, 0.36)');
      horizonGlow.addColorStop(1, 'rgba(34, 211, 238, 0)');
      ctx.fillStyle = horizonGlow;
      ctx.fillRect(0, horizonY - 2, w, 10);

      ctx.restore();
    }

    function updateAndDrawParticles(dt, w, h, px, py) {
      for (var i = 0; i < state.particles.length; i += 1) {
        var p = state.particles[i];
        p.x += p.vx * dt;
        p.y += p.vy * dt + Math.sin(state.simTimeSec * 1.4 + p.phase) * 0.002 * dt;

        if (p.x < -0.04) p.x = 1.04;
        if (p.x > 1.04) p.x = -0.04;
        if (p.y < 0.08) p.y = 0.94;
        if (p.y > 0.96) p.y = 0.1;

        var drawX = p.x * w + px * (10 + p.radius * 5);
        var drawY = p.y * h + py * (6 + p.radius * 3);
        var flicker = 0.72 + 0.28 * Math.sin(state.simTimeSec * 2.4 + p.phase);
        var a = (p.alpha * flicker).toFixed(3);

        ctx.fillStyle =
          p.kind === 'gold'
            ? 'rgba(250, 204, 21, ' + a + ')'
            : p.kind === 'cyan'
              ? 'rgba(34, 211, 238, ' + a + ')'
              : 'rgba(167, 243, 208, ' + a + ')';

        ctx.beginPath();
        ctx.arc(drawX, drawY, p.radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function drawSpinningBall(bx, by, radius, angle) {
      ctx.save();
      ctx.translate(bx, by);

      // Outer cyan/gold halo
      var halo = ctx.createRadialGradient(0, 0, radius * 0.3, 0, 0, radius * 2.5);
      halo.addColorStop(0, 'rgba(250, 204, 21, 0.42)');
      halo.addColorStop(0.45, 'rgba(34, 211, 238, 0.22)');
      halo.addColorStop(1, 'rgba(34, 211, 238, 0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(0, 0, radius * 2.5, 0, Math.PI * 2);
      ctx.fill();

      // Ball sphere shading
      ctx.beginPath();
      ctx.arc(0, 0, radius, 0, Math.PI * 2);
      var sphere = ctx.createRadialGradient(-radius * 0.32, -radius * 0.34, radius * 0.12, 0, 0, radius);
      sphere.addColorStop(0, '#ffffff');
      sphere.addColorStop(0.55, '#e2e8f0');
      sphere.addColorStop(1, '#334155');
      ctx.fillStyle = sphere;
      ctx.fill();
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.7)';
      ctx.lineWidth = 1.2;
      ctx.stroke();

      // Rotating geometric panel seams clipped to sphere
      ctx.save();
      ctx.beginPath();
      ctx.arc(0, 0, radius - 0.5, 0, Math.PI * 2);
      ctx.clip();
      ctx.rotate(angle);

      ctx.fillStyle = '#0f172a';
      ctx.beginPath();
      for (var k = 0; k < 5; k += 1) {
        var theta = (k * Math.PI * 2) / 5 - Math.PI / 2;
        var px = Math.cos(theta) * radius * 0.42;
        var py = Math.sin(theta) * radius * 0.42;
        if (k === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = 'rgba(15, 23, 42, 0.65)';
      ctx.lineWidth = Math.max(1, radius * 0.12);
      for (var s = 0; s < 5; s += 1) {
        var ang = (s * Math.PI * 2) / 5 - Math.PI / 2;
        ctx.beginPath();
        ctx.moveTo(Math.cos(ang) * radius * 0.4, Math.sin(ang) * radius * 0.4);
        ctx.lineTo(Math.cos(ang) * radius * 1.15, Math.sin(ang) * radius * 1.15);
        ctx.stroke();
      }
      ctx.restore();
      ctx.restore();
    }

    function drawTrailAndSparks(dt, w, h) {
      // Draw continuous energy ribbon behind the ball
      var pts = state.trailPoints;
      if (pts.length > 2) {
        for (var i = 1; i < pts.length; i += 1) {
          var p0 = pts[i - 1];
          var p1 = pts[i];
          if (Math.hypot(p1.x - p0.x, p1.y - p0.y) > w * 0.25) continue;
          var frac = i / pts.length;

          // Cyan outer energy trail
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.strokeStyle = 'rgba(34, 211, 238, ' + (frac * 0.58).toFixed(3) + ')';
          ctx.lineWidth = frac * 11;
          ctx.lineCap = 'round';
          ctx.stroke();

          // Gold hot core trail
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.strokeStyle = 'rgba(250, 204, 21, ' + (frac * 0.72).toFixed(3) + ')';
          ctx.lineWidth = frac * 4.2;
          ctx.lineCap = 'round';
          ctx.stroke();
        }
      }

      // Draw & step burst sparks at boot-ball contact
      for (var j = state.sparks.length - 1; j >= 0; j -= 1) {
        var sp = state.sparks[j];
        sp.life -= dt;
        if (sp.life <= 0) {
          state.sparks.splice(j, 1);
          continue;
        }
        sp.x += sp.vx * dt;
        sp.y += sp.vy * dt;
        sp.vy += h * 0.22 * dt; // subtle gravity
        var alpha = clamp(sp.life / sp.maxLife, 0, 1);

        ctx.fillStyle =
          sp.gold
            ? 'rgba(250, 204, 21, ' + alpha.toFixed(3) + ')'
            : 'rgba(34, 211, 238, ' + alpha.toFixed(3) + ')';
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, sp.size * alpha + 0.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function drawArticulatedFootballer(w, h, u, cycleIdx, dt, px, py) {
      var pose = computePose(u);
      var isCompact = w < 640;
      var figureScale = isCompact ? clamp(h * 0.0038, 1.45, 2.3) : clamp(h * 0.0048, 2.0, 3.35);

      // Anchor in lower-right stadium foreground so central UI cards remain airy
      var baseX = (isCompact ? w * 0.72 : w * 0.73) + pose.runnerShiftX * w * 0.38 + px * 26;
      var groundY = (isCompact ? h * 0.87 : h * 0.89) + py * 14;
      var hipX = baseX;
      var hipY = groundY - 46 * figureScale + pose.runnerBobY * h;

      // Ground shadow beneath player
      ctx.save();
      var shadowGrad = ctx.createRadialGradient(hipX, groundY + 4, 4, hipX, groundY + 4, 34 * figureScale);
      shadowGrad.addColorStop(0, 'rgba(2, 6, 23, 0.72)');
      shadowGrad.addColorStop(0.6, 'rgba(34, 211, 238, 0.14)');
      shadowGrad.addColorStop(1, 'rgba(2, 6, 23, 0)');
      ctx.fillStyle = shadowGrad;
      ctx.beginPath();
      ctx.ellipse(hipX, groundY + 4, 32 * figureScale, 7.5 * figureScale, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // Anatomical proportions (units scaled by `figureScale`)
      var torsoLen = 25 * figureScale;
      var shoulderOffsetY = -torsoLen;
      var thighLen = 23 * figureScale;
      var shinLen = 22.5 * figureScale;
      var upperArmLen = 15 * figureScale;
      var forearmLen = 13.5 * figureScale;

      var bodyFill = '#0b1424';
      var backBodyFill = '#070e1b';
      var rimCyan = 'rgba(34, 211, 238, 0.68)';
      var rimGold = 'rgba(250, 204, 21, 0.56)';

      // Compute torso joints
      var shX = hipX + Math.sin(pose.torsoLean) * torsoLen;
      var shY = hipY + Math.cos(pose.torsoLean) * shoulderOffsetY;

      var headX = shX + Math.sin(pose.torsoLean * 0.75) * (10.2 * figureScale);
      var headY = shY - Math.cos(pose.torsoLean * 0.75) * (10.2 * figureScale);

      function solveLeg(hipAngle, kneeBend) {
        var totalHip = hipAngle + pose.torsoLean * 0.3;
        var kx = hipX + Math.sin(totalHip) * thighLen;
        var ky = hipY + Math.cos(totalHip) * thighLen;
        var totalShin = totalHip + kneeBend;
        var ax = kx + Math.sin(totalShin) * shinLen;
        var ay = ky + Math.cos(totalShin) * shinLen;
        // Boot toe facing left (toward strike direction)
        var footAngle = totalShin - 1.32;
        var tx = ax + Math.sin(footAngle) * (8.5 * figureScale);
        var ty = ay + Math.cos(footAngle) * (8.5 * figureScale);
        return { kx: kx, ky: ky, ax: ax, ay: ay, tx: tx, ty: ty };
      }

      function solveArm(shAngle, elbowBend) {
        var totalSh = shAngle + pose.torsoLean * 0.45;
        var ex = shX + Math.sin(totalSh) * upperArmLen;
        var ey = shY + Math.cos(totalSh) * upperArmLen;
        var totalFore = totalSh - elbowBend;
        var wx = ex + Math.sin(totalFore) * forearmLen;
        var wy = ey + Math.cos(totalFore) * forearmLen;
        return { ex: ex, ey: ey, wx: wx, wy: wy };
      }

      var leftLeg = solveLeg(pose.leftHip, pose.leftKnee);
      var rightLeg = solveLeg(pose.rightHip, pose.rightKnee);
      var leftArm = solveArm(pose.leftShoulder, 0.78);
      var rightArm = solveArm(pose.rightShoulder, 0.88);

      // 1. Back Arm (right arm) & Back/Support Leg (left leg)
      drawTaperedLimb(ctx, shX, shY, rightArm.ex, rightArm.ey, 3.6 * figureScale, 2.9 * figureScale, backBodyFill, null);
      drawTaperedLimb(ctx, rightArm.ex, rightArm.ey, rightArm.wx, rightArm.wy, 2.8 * figureScale, 2.0 * figureScale, backBodyFill, null);

      drawTaperedLimb(ctx, hipX, hipY, leftLeg.kx, leftLeg.ky, 5.4 * figureScale, 3.8 * figureScale, backBodyFill, 'rgba(34, 211, 238, 0.28)');
      drawTaperedLimb(ctx, leftLeg.kx, leftLeg.ky, leftLeg.ax, leftLeg.ay, 3.7 * figureScale, 2.4 * figureScale, backBodyFill, 'rgba(34, 211, 238, 0.25)');
      drawTaperedLimb(ctx, leftLeg.ax, leftLeg.ay, leftLeg.tx, leftLeg.ty, 2.5 * figureScale, 1.8 * figureScale, backBodyFill, null);

      // 2. Athletic Torso (shoulders wider than waist)
      drawTaperedLimb(ctx, shX, shY, hipX, hipY, 7.6 * figureScale, 5.6 * figureScale, bodyFill, rimCyan);

      // Subtle jersey number/stripe highlight on torso
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(lerp(shX, hipX, 0.2), lerp(shY, hipY, 0.2));
      ctx.lineTo(lerp(shX, hipX, 0.72), lerp(shY, hipY, 0.72));
      ctx.strokeStyle = 'rgba(250, 204, 21, 0.34)';
      ctx.lineWidth = 1.8 * figureScale;
      ctx.lineCap = 'round';
      ctx.stroke();
      ctx.restore();

      // 3. Head with subtle cyan rim-light
      ctx.save();
      ctx.beginPath();
      ctx.arc(headX, headY, 5.5 * figureScale, 0, Math.PI * 2);
      ctx.fillStyle = bodyFill;
      ctx.fill();
      ctx.beginPath();
      ctx.arc(headX, headY, 5.5 * figureScale, Math.PI * 0.72, Math.PI * 1.62);
      ctx.strokeStyle = rimCyan;
      ctx.lineWidth = Math.max(1.4, 1.2 * figureScale);
      ctx.stroke();
      ctx.restore();

      // 4. Striking Leg (Right leg — foreground with crisp cyan/gold rim highlight)
      drawTaperedLimb(ctx, hipX, hipY, rightLeg.kx, rightLeg.ky, 5.6 * figureScale, 4.0 * figureScale, bodyFill, rimCyan);
      drawTaperedLimb(ctx, rightLeg.kx, rightLeg.ky, rightLeg.ax, rightLeg.ay, 3.9 * figureScale, 2.5 * figureScale, bodyFill, rimCyan);
      drawTaperedLimb(ctx, rightLeg.ax, rightLeg.ay, rightLeg.tx, rightLeg.ty, 2.6 * figureScale, 1.9 * figureScale, bodyFill, rimGold);

      // 5. Front Counter-Arm (Left arm)
      drawTaperedLimb(ctx, shX, shY, leftArm.ex, leftArm.ey, 3.7 * figureScale, 2.9 * figureScale, bodyFill, rimCyan);
      drawTaperedLimb(ctx, leftArm.ex, leftArm.ey, leftArm.wx, leftArm.wy, 2.8 * figureScale, 2.0 * figureScale, bodyFill, rimCyan);

      // 6. Ball Trajectory Synchronized with Strike Moment (u = 0.595)
      var ballRadius = 5.2 * figureScale;
      var impactX = rightLeg.tx - 4 * figureScale;
      var impactY = rightLeg.ty - 2 * figureScale;
      var ballX;
      var ballY;

      if (u < 0.59) {
        // Incoming bouncing pass from right/top-right dropping cleanly into striking zone
        var approachT = smoothstep(0.0, 0.59, u);
        var startX = hipX - 42 * figureScale;
        var startY = groundY - 62 * figureScale;
        ballX = lerp(startX, impactX, approachT) + Math.sin(approachT * Math.PI) * 26 * figureScale;
        ballY = lerp(startY, impactY, approachT) - Math.sin(approachT * Math.PI) * 18 * figureScale;
        state.ballAngle += dt * 4.5;
      } else {
        // Struck volley rockets upward-left across the stadium night sky!
        var flightT = clamp((u - 0.59) / 0.41, 0, 1);
        var easedFlight = 1 - Math.pow(1 - flightT, 1.85);
        var endX = isCompact ? w * 0.04 : w * 0.08;
        var endY = h * 0.24;
        ballX = lerp(impactX, endX, easedFlight);
        ballY = lerp(impactY, endY, easedFlight) - Math.sin(flightT * Math.PI) * (h * 0.14);
        state.ballAngle -= dt * 16.5;

        // Trigger radial impact shockwave & cyan/gold spark burst once per strike cycle
        if (state.lastCycleIndex !== cycleIdx || !state.impactTriggeredInCycle) {
          state.impactTriggeredInCycle = true;
          state.lastCycleIndex = cycleIdx;
          for (var s = 0; s < 16; s += 1) {
            var spAngle = Math.PI + (Math.random() - 0.5) * 1.9;
            var speed = (90 + Math.random() * 210) * (figureScale / 2.4);
            state.sparks.push({
              x: impactX,
              y: impactY,
              vx: Math.cos(spAngle) * speed,
              vy: Math.sin(spAngle) * speed - 40,
              size: 1.8 + Math.random() * 2.4,
              life: 0.45 + Math.random() * 0.4,
              maxLife: 0.85,
              gold: s % 2 === 0,
            });
          }
        }
      }

      if (u < 0.55) {
        state.impactTriggeredInCycle = false;
      }

      // Impact ring pulse right after contact
      if (u >= 0.585 && u <= 0.74) {
        var ringT = (u - 0.585) / 0.155;
        var ringR = lerp(ballRadius * 0.9, ballRadius * 6.5, ringT);
        var ringAlpha = (1 - ringT) * 0.65;
        ctx.save();
        ctx.strokeStyle = 'rgba(34, 211, 238, ' + ringAlpha.toFixed(3) + ')';
        ctx.lineWidth = 2.2 * (1 - ringT) + 0.6;
        ctx.beginPath();
        ctx.arc(impactX, impactY, ringR, 0, Math.PI * 2);
        ctx.stroke();

        ctx.strokeStyle = 'rgba(250, 204, 21, ' + (ringAlpha * 0.7).toFixed(3) + ')';
        ctx.lineWidth = 1.4 * (1 - ringT);
        ctx.beginPath();
        ctx.arc(impactX, impactY, ringR * 0.68, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // Record ball trail buffer (shorter before strike, vivid after strike)
      if (!isReducedMotion()) {
        state.trailPoints.push({ x: ballX, y: ballY });
        var maxTrail = u >= 0.59 ? 30 : 12;
        while (state.trailPoints.length > maxTrail) {
          state.trailPoints.shift();
        }
      }

      drawTrailAndSparks(dt, w, h);
      drawSpinningBall(ballX, ballY, ballRadius, state.ballAngle);
    }

    function renderFrame(dt) {
      if (state.destroyed || !state.canvasActive) return;

      var w = state.width;
      var h = state.height;
      if (w <= 0 || h <= 0) return;

      // Ease pointer parallax
      state.px += (state.targetPx - state.px) * clamp(dt * 4.5, 0.02, 0.25);
      state.py += (state.targetPy - state.py) * clamp(dt * 4.5, 0.02, 0.25);

      state.simTimeSec += dt;
      var cycleDuration = 5.2;
      var cycleIdx = Math.floor(state.simTimeSec / cycleDuration);
      var u = (state.simTimeSec % cycleDuration) / cycleDuration;

      ctx.save();
      ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      drawBackgroundAtmosphere(w, h, state.simTimeSec, state.px, state.py);
      updateAndDrawParticles(dt, w, h, state.px, state.py);
      drawArticulatedFootballer(w, h, u, cycleIdx, dt, state.px, state.py);

      ctx.restore();
    }

    function loop(timestamp) {
      if (state.destroyed || !state.canvasActive || document.hidden || isReducedMotion()) {
        state.rafId = 0;
        return;
      }

      if (!state.lastTimeMs) state.lastTimeMs = timestamp;
      var dt = clamp((timestamp - state.lastTimeMs) / 1000, 0.001, 0.05);
      state.lastTimeMs = timestamp;

      renderFrame(dt);
      state.rafId = window.requestAnimationFrame(loop);
    }

    function startLoop() {
      if (state.destroyed || !state.canvasActive) return;
      stopLoop();
      if (isReducedMotion()) {
        // Draw crisp static strike hero frame once
        state.simTimeSec = 3.12;
        state.trailPoints = [];
        renderFrame(0.016);
        return;
      }
      if (document.hidden) return;
      state.lastTimeMs = 0;
      state.rafId = window.requestAnimationFrame(loop);
    }

    function stopLoop() {
      if (state.rafId) {
        window.cancelAnimationFrame(state.rafId);
        state.rafId = 0;
      }
    }

    function activateCanvasFallback() {
      if (state.destroyed || state.videoFallbackStarted) return;
      state.videoFallbackStarted = true;
      hideVideoAndPhoto();
      canvasEl.style.display = 'block';
      state.canvasActive = true;
      resizeCanvas();
      startLoop();
    }

    function handlePointerMove(e) {
      if (!state.canvasActive || isReducedMotion()) return;
      var clientX = e.touches && e.touches[0] ? e.touches[0].clientX : e.clientX;
      var clientY = e.touches && e.touches[0] ? e.touches[0].clientY : e.clientY;
      if (typeof clientX !== 'number' || typeof clientY !== 'number') return;
      var w = window.innerWidth || 1280;
      var h = window.innerHeight || 720;
      state.targetPx = clamp((clientX / w - 0.5) * 2, -1, 1);
      state.targetPy = clamp((clientY / h - 0.5) * 2, -1, 1);
    }

    function handleVisibilityChange() {
      if (!state.canvasActive) return;
      if (document.hidden) {
        stopLoop();
      } else {
        startLoop();
      }
    }

    function handleReducedMotionChange() {
      if (videoEl && !state.videoFallbackStarted) {
        if (isReducedMotion()) {
          try {
            videoEl.pause();
          } catch {
            // ignore
          }
        } else {
          videoEl.play().catch(function () {});
        }
      }
      if (state.canvasActive) {
        startLoop();
      }
    }

    window.addEventListener('resize', resizeCanvas, { passive: true });
    window.addEventListener('pointermove', handlePointerMove, { passive: true });
    window.addEventListener('touchmove', handlePointerMove, { passive: true });
    document.addEventListener('visibilitychange', handleVisibilityChange);
    if (reducedMotionQuery && typeof reducedMotionQuery.addEventListener === 'function') {
      reducedMotionQuery.addEventListener('change', handleReducedMotionChange);
    }

    // Engine selection: try primary MP4 video first; verify asset exists & is video/*; otherwise launch canvas immediately
    if (videoEl) {
      var sourceEl = videoEl.querySelector('source');
      var srcUrl =
        (sourceEl && sourceEl.getAttribute('src')) ||
        videoEl.getAttribute('src') ||
        '/videos/apex-footballer-loop.mp4';

      var videoPlayable = false;
      var markVideoPlayable = function () {
        if (state.destroyed || state.videoFallbackStarted) return;
        videoPlayable = true;
        showVideoOnly();
        if (isReducedMotion()) {
          try {
            videoEl.pause();
          } catch {
            // ignore
          }
        } else {
          videoEl.play().catch(function () {
            activateCanvasFallback();
          });
        }
      };

      videoEl.addEventListener('loadeddata', markVideoPlayable, { once: true });
      videoEl.addEventListener('canplay', markVideoPlayable, { once: true });
      videoEl.addEventListener('error', activateCanvasFallback, { once: true });
      if (sourceEl) {
        sourceEl.addEventListener('error', activateCanvasFallback, { once: true });
      }

      // Fast HEAD probe catches SPA HTML fallback or missing MP4 file immediately
      if (typeof window.fetch === 'function' && srcUrl) {
        window
          .fetch(srcUrl, { method: 'HEAD' })
          .then(function (res) {
            var ct = (res.headers && res.headers.get('content-type')) || '';
            if (!res.ok || ct.toLowerCase().indexOf('video/') !== 0) {
              activateCanvasFallback();
            }
          })
          .catch(function () {
            activateCanvasFallback();
          });
      }

      // Safety timeout if neither video playback nor error resolves quickly
      window.setTimeout(function () {
        if (!videoPlayable && videoEl.readyState < 2) {
          activateCanvasFallback();
        }
      }, 1200);
    } else {
      activateCanvasFallback();
    }

    function destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      state.canvasActive = false;
      stopLoop();
      window.removeEventListener('resize', resizeCanvas);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('touchmove', handlePointerMove);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (reducedMotionQuery && typeof reducedMotionQuery.removeEventListener === 'function') {
        reducedMotionQuery.removeEventListener('change', handleReducedMotionChange);
      }
      instances.delete(stageEl);
    }

    return { destroy: destroy };
  }

  function initStage(stageEl) {
    if (!stageEl || instances.has(stageEl)) return instances.get(stageEl) || null;
    var engine = createEngine(stageEl);
    if (engine) {
      instances.set(stageEl, engine);
    }
    return engine;
  }

  function initAll(root) {
    var scope = root && typeof root.querySelectorAll === 'function' ? root : document;
    var stages = scope.querySelectorAll('.apex-bg-stage');
    for (var i = 0; i < stages.length; i += 1) {
      initStage(stages[i]);
    }
  }

  function destroyStage(stageEl) {
    var existing = stageEl ? instances.get(stageEl) : null;
    if (existing) existing.destroy();
  }

  globalScope.ApexAnimatedBg = {
    init: initStage,
    initAll: initAll,
    destroy: destroyStage,
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      initAll(document);
    });
  } else {
    initAll(document);
  }
})(typeof window !== 'undefined' ? window : globalThis);
