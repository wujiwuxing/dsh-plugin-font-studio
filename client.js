/**
 * dsh-plugin-font-studio — client bundle
 *
 * Settings panel (设置 → 左侧导航「字体工作室」) for the three typography roles that
 * the official theme service owns: body text, code and terminal.
 *
 * The bundle is loaded verbatim by the web shell through
 * `window.__ModuleLoader__`, so it must not import anything: `react` is the only
 * module requested, and every cdylib/dsh package is reached through the plugin
 * context (`ctx.locale`, `ctx.slots`, `ctx.get('theme')`).
 *
 * Writes go straight to the theme service (`setFontFamily` / `setFontSize`), so
 * changes are persisted by DSH itself and survive plugin removal. The local font
 * list is read from the host plugin's own route `GET /font-studio/fonts`; that
 * route only reads the operating system font registry — nothing is sent out.
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-font-studio',
  factory: function factory(require) {
    const React = require('react');
    const h = React.createElement;
    const useState = React.useState;
    const useEffect = React.useEffect;
    const useMemo = React.useMemo;
    const useRef = React.useRef;
    const useCallback = React.useCallback;
    const useLayoutEffect = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect;

    const NS = 'settings.font-studio';
    const SECTION_ID = 'font-studio';
    const FONTS_ROUTE = '/font-studio/fonts';
    /** Text-colour state (GET reads, PUT replaces) owned by the host plugin. */
    const STATE_ROUTE = '/font-studio/state';
    /** Metadata of the wallpaper the Monet mode samples its colour from. */
    const WALLPAPER_ROUTE = '/font-studio/wallpaper';
    const WALLPAPER_IMAGE_ROUTE = '/font-studio/wallpaper/image';

    const ROLES = ['text', 'code', 'terminal'];

    /** Mirrors FONT_SIZE_SPECS of the theme service; the bounds are not negotiable. */
    const SPECS = {
      text: { min: 10, max: 22, default: 14 },
      code: { min: 10, max: 16, default: 11 },
      terminal: { min: 10, max: 20, default: 13 },
    };

    const RENDER_FALLBACK = {
      text: 'system-ui, -apple-system, "Segoe UI", "微软雅黑", "Microsoft YaHei", sans-serif',
      code: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      terminal: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    };

    const THEME_POLL_MS = 250;
    const THEME_POLL_BUDGET_MS = 6000;
    const THEME_SLOW_POLL_MS = 1500;
    const FONT_FETCH_TIMEOUT_MS = 8000;
    const MAX_VISIBLE_FONTS = 300;
    const NOTICE_TTL_MS = 5000;
    /** Popover geometry: fixed to the viewport, flipped above when the field is near the bottom. */
    const POPOVER_GAP = 4;
    const POPOVER_VIEWPORT_PAD = 8;
    const POPOVER_MIN_HEIGHT = 180;
    const POPOVER_MAX_HEIGHT = 280;


    // ------------------------------------------------------------ monet core
    // Inlined from monet-core.js (zero-dependency Material You palette core).
    // It produces the five text-colour roles of the wallpaper-driven Monet
    // mode; the export guard of the standalone file is left out.

    // monet-core.js
    // Zero-dependency Material You / Monet dynamic color core.
    // Pure functions only: no import / export / require / top-level side effects.
    // Safe to inline into an ESM bundle by deleting the final export guard.
    "use strict";

    // ---------------------------------------------------------------------------
    // Small helpers
    // ---------------------------------------------------------------------------

    function monetClamp(x, lo, hi) {
      return x < lo ? lo : x > hi ? hi : x;
    }

    function monetSign(x) {
      return x < 0 ? -1 : x > 0 ? 1 : 0;
    }

    // ---------------------------------------------------------------------------
    // Matrices (D65). CAM16 cone space, XYZ and linear sRGB.
    // ---------------------------------------------------------------------------

    const MONET_D65 = [95.047, 100.0, 108.883];

    const MONET_XYZ_TO_CAM16RGB = [
      [0.401288, 0.650173, -0.051461],
      [-0.250268, 1.204414, 0.045854],
      [-0.002079, 0.048952, 0.953127],
    ];

    const MONET_CAM16RGB_TO_XYZ = [
      [1.8620678, -1.0112547, 0.14918678],
      [0.38752654, 0.62144744, -0.00897398],
      [-0.0158415, -0.03412294, 1.0499644],
    ];

    const MONET_SRGB_TO_XYZ = [
      [0.41233895, 0.35762064, 0.18051042],
      [0.2126, 0.7152, 0.0722],
      [0.01932141, 0.11916382, 0.95034478],
    ];

    const MONET_XYZ_TO_SRGB = [
      [3.2406, -1.5372, -0.4986],
      [-0.9689, 1.8758, 0.0415],
      [0.0557, -0.204, 1.057],
    ];

    // ---------------------------------------------------------------------------
    // CIE L* (tone) <-> luminance Y, both on the 0..100 scale.
    // ---------------------------------------------------------------------------

    function monetYFromLstar(lstar) {
      if (lstar > 8.0) {
        const f = (lstar + 16.0) / 116.0;
        return f * f * f * 100.0;
      }
      return (lstar / (24389.0 / 27.0)) * 100.0;
    }

    function monetLstarFromY(y) {
      const t = y / 100.0;
      const e = 216.0 / 24389.0;
      const f = t <= e ? (841.0 / 108.0) * t + 4.0 / 29.0 : Math.cbrt(t);
      return 116.0 * f - 16.0;
    }

    // ---------------------------------------------------------------------------
    // sRGB transfer functions, on the 0..100 linear scale.
    // ---------------------------------------------------------------------------

    function monetLinearized(component) {
      const n = monetClamp(component, 0, 255) / 255.0;
      if (n <= 0.040449936) {
        return (n / 12.92) * 100.0;
      }
      return Math.pow((n + 0.055) / 1.055, 2.4) * 100.0;
    }

    function monetDelinearized(component) {
      const n = component / 100.0;
      const d = n <= 0.0031308 ? n * 12.92 : 1.055 * Math.pow(n, 1.0 / 2.4) - 0.055;
      return monetClamp(Math.round(monetClamp(d, 0.0, 1.0) * 255.0), 0, 255);
    }

    // ---------------------------------------------------------------------------
    // CAM16 viewing conditions (Material defaults). Computed once, then cached.
    //
    //   white point ......... D65 = [95.047, 100.000, 108.883]
    //   adapting luminance .. LA = (200/pi) * Y(L*=50)/100 = 11.7257
    //   background ......... L* = 50  ->  n = Y/100 = 0.184187
    //   surround ............ 2.0 (average) -> F = 1.0, c = 0.69, Nc = 2.0
    //   adaptation .......... d = 1.0 (CAM16 "discounting the illuminant")
    //   derived ............. fl = 0.388481, z = 1.909170,
    //                         nbb = ncb = 1.016919, aw = 29.998675
    //
    // d = 1.0 is chosen deliberately: it applies full von Kries adaptation, so the
    // D65 white point maps to an exactly neutral CAM16 response. That makes every
    // pure gray report chroma exactly 0 (white, black and #808080 all do), which is
    // what the variants rely on for the neutral / monochrome roles. The cost is a
    // <=1.05 deviation on the published HCT chroma triples versus the partial
    // adaptation value d = 0.8451 (see the note in monetSrgbToHct).
    // ---------------------------------------------------------------------------

    // All mutable module state lives in this one object (allocations only: no I/O,
    // no globals touched), so the file body is pure declarations and stays safe to
    // inline as a plain script. `vc` caches the CAM16 viewing conditions, `tones`
    // caches rendered tone hexes.
    const MONET_STATE = { vc: null, tones: null };

    function monetViewingConditions() {
      if (MONET_STATE.vc !== null) {
        return MONET_STATE.vc;
      }

      const whitepoint = MONET_D65;
      const adaptingLuminance = ((200.0 / Math.PI) * monetYFromLstar(50.0)) / 100.0;
      const backgroundLstar = 50.0;
      const surround = 2.0;

      const m = MONET_XYZ_TO_CAM16RGB;
      const rW = whitepoint[0] * m[0][0] + whitepoint[1] * m[0][1] + whitepoint[2] * m[0][2];
      const gW = whitepoint[0] * m[1][0] + whitepoint[1] * m[1][1] + whitepoint[2] * m[1][2];
      const bW = whitepoint[0] * m[2][0] + whitepoint[1] * m[2][1] + whitepoint[2] * m[2][2];

      const f = 0.8 + surround / 10.0;
      const c = f >= 0.9
        ? 0.59 + 0.1 * (f - 0.9) * 10.0
        : 0.525 + 0.065 * (f - 0.8) * 10.0;

      const d = 1.0;

      const rgbD = [
        (d * 100.0) / rW + 1.0 - d,
        (d * 100.0) / gW + 1.0 - d,
        (d * 100.0) / bW + 1.0 - d,
      ];

      const k = 1.0 / (5.0 * adaptingLuminance + 1.0);
      const k4 = k * k * k * k;
      const k4F = 1.0 - k4;
      const fl = k4 * adaptingLuminance + 0.1 * k4F * k4F * Math.cbrt(5.0 * adaptingLuminance);

      const n = monetYFromLstar(backgroundLstar) / whitepoint[1];
      const z = 1.48 + Math.sqrt(n);
      const nbb = 0.725 / Math.pow(n, 0.2);
      const ncb = nbb;

      const rgbAFactors = [
        Math.pow((fl * rgbD[0] * rW) / 100.0, 0.42),
        Math.pow((fl * rgbD[1] * gW) / 100.0, 0.42),
        Math.pow((fl * rgbD[2] * bW) / 100.0, 0.42),
      ];
      const rgbA = [
        (400.0 * rgbAFactors[0]) / (rgbAFactors[0] + 27.13),
        (400.0 * rgbAFactors[1]) / (rgbAFactors[1] + 27.13),
        (400.0 * rgbAFactors[2]) / (rgbAFactors[2] + 27.13),
      ];
      const aw = ((40.0 * rgbA[0] + 20.0 * rgbA[1] + rgbA[2]) / 20.0) * nbb;

      // Fold XYZ -> linear sRGB into the CAM16 cone -> XYZ matrix once, so the
      // inverse path is a single matrix product. Rows stay on the 0..100 scale, so
      // the D65 white point maps to linear [100, 100, 100].
      const c2x = MONET_CAM16RGB_TO_XYZ;
      const x2s = MONET_XYZ_TO_SRGB;
      const toLinRgb = [];
      for (let i = 0; i < 3; i++) {
        const row = [0.0, 0.0, 0.0];
        for (let j = 0; j < 3; j++) {
          row[j] = x2s[i][0] * c2x[0][j] + x2s[i][1] * c2x[1][j] + x2s[i][2] * c2x[2][j];
        }
        toLinRgb.push(row);
      }

      const vc = {
        aw: aw,
        nbb: nbb,
        nbbInv: 1.0 / nbb,
        ncb: ncb,
        fl: fl,
        flScaled: fl / 100.0,
        flInv100: 100.0 / fl,
        rgbD: rgbD,
        rgbDInv: [1.0 / rgbD[0], 1.0 / rgbD[1], 1.0 / rgbD[2]],
        z: z,
        chromaConst: Math.pow(1.64 - Math.pow(0.29, n), 0.73),
        jExp: c * z,
        jExpInv: 1.0 / (c * z),
        p1Base: (50000.0 / 13.0) * ncb,
        toLinRgb: toLinRgb,
        yRow: c2x[1],
      };

      MONET_STATE.vc = vc;
      return vc;
    }

    // ---------------------------------------------------------------------------
    // CAM16 forward: XYZ (0..100) -> { hue deg, chroma, j }
    // ---------------------------------------------------------------------------

    function monetCam16FromXyz(x, y, z, v) {
      const m = MONET_XYZ_TO_CAM16RGB;
      const rD = v.rgbD[0] * (x * m[0][0] + y * m[0][1] + z * m[0][2]);
      const gD = v.rgbD[1] * (x * m[1][0] + y * m[1][1] + z * m[1][2]);
      const bD = v.rgbD[2] * (x * m[2][0] + y * m[2][1] + z * m[2][2]);

      const fs = v.flScaled;
      const rAF = Math.pow(fs * Math.abs(rD), 0.42);
      const gAF = Math.pow(fs * Math.abs(gD), 0.42);
      const bAF = Math.pow(fs * Math.abs(bD), 0.42);

      const rA = monetSign(rD) * ((400.0 * rAF) / (rAF + 27.13));
      const gA = monetSign(gD) * ((400.0 * gAF) / (gAF + 27.13));
      const bA = monetSign(bD) * ((400.0 * bAF) / (bAF + 27.13));

      const a = (11.0 * rA - 12.0 * gA + bA) / 11.0;
      const b = (rA + gA - 2.0 * bA) / 9.0;

      const u = (20.0 * rA + 20.0 * gA + 21.0 * bA) / 20.0;
      const p2 = (40.0 * rA + 20.0 * gA + bA) / 20.0;

      let hue = Math.atan2(b, a) * (180.0 / Math.PI);
      if (hue < 0.0) {
        hue += 360.0;
      } else if (hue >= 360.0) {
        hue -= 360.0;
      }

      const huePrime = hue < 20.14 ? hue + 360.0 : hue;
      const eHue = 0.25 * (Math.cos((huePrime * Math.PI) / 180.0 + 2.0) + 3.8);
      const t = (v.p1Base * eHue * Math.hypot(a, b)) / (u + 0.305);

      const j = 100.0 * Math.pow((p2 * v.nbb) / v.aw, v.jExp);
      const chroma = Math.pow(t, 0.9) * Math.sqrt(j / 100.0) * v.chromaConst;

      return { hue: hue, chroma: chroma, j: j };
    }

    // ---------------------------------------------------------------------------
    // CAM16 inverse: (hue, chroma, j) -> linear sRGB 0..100, written to out[0..2].
    // Returns Y so callers can drive a luminance search without extra work.
    // ---------------------------------------------------------------------------

    function monetLinearRgbFromCam16(hue, chroma, j, v, out) {
      const hRad = (hue * Math.PI) / 180.0;
      const cosH = Math.cos(hRad);
      const sinH = Math.sin(hRad);

      const p2 = v.aw * Math.pow(j / 100.0, v.jExpInv) * v.nbbInv;

      let gamma = 0.0;
      if (chroma > 0.0 && j > 0.0) {
        const alpha = chroma / Math.sqrt(j / 100.0);
        const t = Math.pow(alpha / v.chromaConst, 1.0 / 0.9);
        const eHue = 0.25 * (Math.cos(hRad + 2.0) + 3.8);
        const denom = (23.0 * v.p1Base * eHue + 11.0 * t * cosH) + 108.0 * t * sinH;
        if (denom !== 0.0) {
          gamma = (23.0 * (p2 + 0.305) * t) / denom;
        }
      }

      const a = gamma * cosH;
      const b = gamma * sinH;

      const rA = ((460.0 * p2 + 451.0 * a) + 288.0 * b) / 1403.0;
      const gA = ((460.0 * p2 - 891.0 * a) - 261.0 * b) / 1403.0;
      const bA = ((460.0 * p2 - 220.0 * a) - 6300.0 * b) / 1403.0;

      const rAbs = Math.min(Math.abs(rA), 399.999999);
      const gAbs = Math.min(Math.abs(gA), 399.999999);
      const bAbs = Math.min(Math.abs(bA), 399.999999);
      const rC = (27.13 * rAbs) / (400.0 - rAbs);
      const gC = (27.13 * gAbs) / (400.0 - gAbs);
      const bC = (27.13 * bAbs) / (400.0 - bAbs);

      // Undo the nonlinear response keeping the sign of each adapted component,
      // then undo the von Kries adaptation (divide by rgbD).
      const rF = monetSign(rA) * v.flInv100 * Math.pow(rC, 1.0 / 0.42) * v.rgbDInv[0];
      const gF = monetSign(gA) * v.flInv100 * Math.pow(gC, 1.0 / 0.42) * v.rgbDInv[1];
      const bF = monetSign(bA) * v.flInv100 * Math.pow(bC, 1.0 / 0.42) * v.rgbDInv[2];

      // CAM16 cone RGB -> linear sRGB directly (XYZ folded into the matrix), which
      // keeps the gamut test a simple 0..100 range check on the three channels.
      const m = v.toLinRgb;
      out[0] = (rF * m[0][0] + gF * m[0][1]) + bF * m[0][2];
      out[1] = (rF * m[1][0] + gF * m[1][1]) + bF * m[1][2];
      out[2] = (rF * m[2][0] + gF * m[2][1]) + bF * m[2][2];

      // XYZ Y of the same color, used to solve for the requested tone.
      const yr = v.yRow;
      return (rF * yr[0] + gF * yr[1]) + bF * yr[2];
    }

    // Solve J such that (hue, chroma) has luminance yTarget, leaving the matching
    // linear sRGB in `out`.
    //
    // Y is NOT monotonic in J for saturated colors: as J -> 0 the chroma-per-J
    // ratio alpha = chroma / sqrt(J/100) explodes, the inverse's gamma denominator
    // (23*p1 + 11*t*cos + 108*t*sin) changes sign, and Y plunges through a singular
    // region before rejoining the physical branch. A monotone root finder therefore
    // latches onto a spurious root there and silently returns a far too dark color
    // (that is what broke #0000ff: the correct J is 25.46 while a bracket search
    // settled on 3.11, which is inside the singular region).
    //
    // The seed 11*sqrt(Y) sits on the physical branch for the whole gamut, so a
    // damped Newton iteration started there converges without ever entering the
    // singular region. Steps are capped so one iteration cannot jump across it, and
    // the best iterate seen is kept as a safety net.
    const MONET_SCRATCH = [0.0, 0.0, 0.0];

    function monetSolveJ(hue, chroma, yTarget, v, out) {
      if (!(yTarget > 0.0)) {
        out[0] = 0.0;
        out[1] = 0.0;
        out[2] = 0.0;
        return 0.0;
      }

      let j = 11.0 * Math.sqrt(yTarget);
      if (!(j > 0.02)) {
        j = 0.02;
      } else if (j > 100.0) {
        j = 100.0;
      }

      // Secant on (J, Y): each iteration costs a single forward evaluation, unlike
      // Newton which needs a second probe for the slope.
      let jA = j;
      let yA = monetLinearRgbFromCam16(hue, chroma, jA, v, out);
      let jB = j + (j * 0.05 > 1e-4 ? j * 0.05 : 1e-4);
      if (jB > 220.0) {
        jB = 220.0;
      }
      let yB = monetLinearRgbFromCam16(hue, chroma, jB, v, MONET_SCRATCH);

      let bestJ = jA;
      let bestErr = Math.abs(yA - yTarget);
      let bestR = out[0];
      let bestG = out[1];
      let bestB = out[2];
      const errB = Math.abs(yB - yTarget);
      if (isFinite(errB) && isFinite(yB) && errB < bestErr) {
        bestErr = errB;
        bestJ = jB;
        bestR = MONET_SCRATCH[0];
        bestG = MONET_SCRATCH[1];
        bestB = MONET_SCRATCH[2];
      }

      for (let i = 0; i < 7; i++) {
        if (bestErr <= 1e-9 * (1.0 + yTarget)) {
          break;
        }
        const dy = yB - yA;
        if (!(Math.abs(dy) > 1e-14)) {
          break;
        }
        let next = jB - ((yB - yTarget) * (jB - jA)) / dy;
        if (!isFinite(next)) {
          break;
        }
        // Damped step: never move more than 60% of the current J in one iteration,
        // which keeps the walk from tunnelling into the singular low-J region.
        const maxStep = jB * 0.6 + 0.5;
        if (next > jB + maxStep) {
          next = jB + maxStep;
        } else if (next < jB - maxStep) {
          next = jB - maxStep;
        }
        if (next < 0.01) {
          next = 0.01;
        } else if (next > 220.0) {
          next = 220.0;
        }
        jA = jB;
        yA = yB;
        jB = next;
        yB = monetLinearRgbFromCam16(hue, chroma, jB, v, MONET_SCRATCH);
        const err = Math.abs(yB - yTarget);
        if (isFinite(err) && isFinite(yB) && err < bestErr) {
          bestErr = err;
          bestJ = jB;
          bestR = MONET_SCRATCH[0];
          bestG = MONET_SCRATCH[1];
          bestB = MONET_SCRATCH[2];
        }
      }

      // `out` always receives the linear RGB that belongs to the returned J. The
      // candidates are tracked explicitly because the productive evaluation lives
      // in MONET_SCRATCH, which the next iteration overwrites.
      out[0] = bestR;
      out[1] = bestG;
      out[2] = bestB;
      return bestJ;
    }

    const MONET_GAMUT_EPS = 1e-4; // tolerance on the 0..100 linear scale

    // Classify a linear sRGB triple; returns null when out of gamut.
    function monetLinearInGamut(r, g, b) {
      const lo = -MONET_GAMUT_EPS;
      const hi = 100.0 + MONET_GAMUT_EPS;
      return r >= lo && r <= hi && g >= lo && g <= hi && b >= lo && b <= hi;
    }

    // Same transfer function as monetDelinearized but WITHOUT the 0..255 clamp, so
    // callers can see how far past the gamut edge a color actually is. An excursion
    // under one 8 bit step cannot survive quantisation, so it is a rounding
    // artefact rather than an out of gamut color.
    function monetDelinearizedUnclamped(c) {
      const n = c / 100.0;
      const d = n <= 0.0031308 ? n * 12.92 : 1.055 * Math.pow(n, 1.0 / 2.4) - 0.055;
      return d * 255.0;
    }

    // ---------------------------------------------------------------------------
    // Public API
    // ---------------------------------------------------------------------------

    // rgb = [r, g, b] 0..255 -> { h: 0..360, c: 0..~150, t: 0..100 }
    function monetSrgbToHct(rgb) {
      const rl = monetLinearized(rgb[0]);
      const gl = monetLinearized(rgb[1]);
      const bl = monetLinearized(rgb[2]);
      const s = MONET_SRGB_TO_XYZ;
      const x = (s[0][0] * rl + s[0][1] * gl) + s[0][2] * bl;
      const y = (s[1][0] * rl + s[1][1] * gl) + s[1][2] * bl;
      const z = (s[2][0] * rl + s[2][1] * gl) + s[2][2] * bl;
      const cam = monetCam16FromXyz(x, y, z, monetViewingConditions());
      return { h: cam.hue, c: cam.chroma, t: monetLstarFromY(y) };
    }

    // (h, c, t) -> [r, g, b] 0..255 integers.
    // Out of gamut colors keep hue and tone and give up chroma (bisection on
    // chroma, re-solving J each step) until the color fits sRGB. Channels are
    // never clamped, so hue is preserved rather than skewed.
    function monetHctToSrgb(h, c, t) {
      const v = monetViewingConditions();
      const hue = ((h % 360) + 360) % 360;
      const tone = monetClamp(t, 0.0, 100.0);
      const yTarget = monetYFromLstar(tone);
      const gray = monetDelinearized(yTarget);

      let chroma = c > 0.0 ? c : 0.0;
      if (chroma < 1e-6 || yTarget < 1e-9) {
        return [gray, gray, gray];
      }

      const lin = [0.0, 0.0, 0.0];
      const j = monetSolveJ(hue, chroma, yTarget, v, lin);

      // A triple that pokes at most half an 8 bit step outside sRGB rounds to an
      // in gamut color, so treat it as in gamut instead of shrinking its chroma:
      // the primaries and secondaries sit exactly on the surface and would
      // otherwise lose chroma to floating point dust (e.g. #ffff00 solves to
      // b = -5.6e-4 linear, which is only 0.006/255 in 8 bit terms).
      const r8 = monetDelinearizedUnclamped(lin[0]);
      const g8 = monetDelinearizedUnclamped(lin[1]);
      const b8 = monetDelinearizedUnclamped(lin[2]);
      if (r8 >= -0.5 && r8 <= 255.5 && g8 >= -0.5 && g8 <= 255.5 && b8 >= -0.5 && b8 <= 255.5) {
        return [
          monetClamp(Math.round(r8), 0, 255),
          monetClamp(Math.round(g8), 0, 255),
          monetClamp(Math.round(b8), 0, 255),
        ];
      }

      let lo = 0.0;
      let hi = chroma;
      let bestR = gray;
      let bestG = gray;
      let bestB = gray;
      // 8 bisection steps resolve chroma to chroma/256, far finer than one 8 bit
      // step of output, and each step re-solves J so the count matters for tone
      // ramps (vibrant requests chroma 200, i.e. the deepest gamut walk).
      for (let i = 0; i < 8; i++) {
        const mid = (lo + hi) * 0.5;
        const jm = monetSolveJ(hue, mid, yTarget, v, lin);
        if (monetLinearInGamut(lin[0], lin[1], lin[2])) {
          lo = mid;
          bestR = monetDelinearized(lin[0]);
          bestG = monetDelinearized(lin[1]);
          bestB = monetDelinearized(lin[2]);
        } else {
          hi = mid;
        }
      }
      return [bestR, bestG, bestB];
    }

    // [r, g, b] -> "#rrggbb" (lowercase)
    function monetHexOf(rgb) {
      let out = "#";
      for (let i = 0; i < 3; i++) {
        const v = monetClamp(Math.round(rgb[i]), 0, 255);
        out += (v < 16 ? "0" : "") + v.toString(16);
      }
      return out;
    }

    // 5 bit per channel histogram (32768 buckets), emitting the average color of
    // each non-empty bucket. alpha < 128 pixels are skipped.
    // Returns [{ rgb, population }] sorted by population desc, at most 128 items.
    function monetQuantize(pixels, width, height) {
      const n = Math.min(width * height, pixels.length >> 2);
      const count = new Int32Array(32768);
      const sumR = new Float64Array(32768);
      const sumG = new Float64Array(32768);
      const sumB = new Float64Array(32768);

      for (let i = 0; i < n; i++) {
        const p = i * 4;
        if (pixels[p + 3] < 128) {
          continue;
        }
        const r = pixels[p];
        const g = pixels[p + 1];
        const b = pixels[p + 2];
        const idx = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
        count[idx]++;
        sumR[idx] += r;
        sumG[idx] += g;
        sumB[idx] += b;
      }

      const result = [];
      for (let idx = 0; idx < 32768; idx++) {
        const cnt = count[idx];
        if (cnt > 0) {
          result.push({
            rgb: [Math.round(sumR[idx] / cnt), Math.round(sumG[idx] / cnt), Math.round(sumB[idx] / cnt)],
            population: cnt,
          });
        }
      }

      result.sort(monetCompareByPopulation);
      return result.length > 128 ? result.slice(0, 128) : result;
    }

    function monetCompareByPopulation(a, b) {
      return b.population - a.population;
    }

    // colors = monetQuantize output -> source color [r, g, b] or null.
    // score = chroma * 0.7 + (population / maxPopulation) * 0.7, highest wins,
    // ties broken by larger population so the result is deterministic.
    function monetSourceColorOf(colors) {
      if (!colors || colors.length === 0) {
        return null;
      }
      let maxPopulation = 0;
      for (let i = 0; i < colors.length; i++) {
        if (colors[i].population > maxPopulation) {
          maxPopulation = colors[i].population;
        }
      }
      if (maxPopulation <= 0) {
        return null;
      }
      let best = null;
      let bestScore = -Infinity;
      for (let i = 0; i < colors.length; i++) {
        const color = colors[i];
        const score = monetSrgbToHct(color.rgb).c * 0.7 + (color.population / maxPopulation) * 0.7;
        if (score > bestScore + 1e-9) {
          bestScore = score;
          best = color;
        } else if (Math.abs(score - bestScore) <= 1e-9 && best !== null && color.population > best.population) {
          best = color;
        }
      }
      return best === null ? null : best.rgb;
    }

    const MONET_VARIANTS = ["tonal_spot", "vibrant", "expressive", "fidelity", "neutral", "monochrome"];

    // sourceHct = { h, c } -> palette of { hue, chroma } per role.
    // `contrast` is accepted for API completeness; the palette is independent of it.
    function monetCorePaletteOf(sourceHct, variant, contrast) {
      const h = ((sourceHct.h % 360) + 360) % 360;
      const c = sourceHct.c > 0 ? sourceHct.c : 0;
      const h2 = (h + 60) % 360;

      let primary;
      let secondary;
      let tertiary;
      let neutral;
      let neutralVariant;

      if (variant === "vibrant") {
        primary = { hue: h, chroma: 200 };
        secondary = { hue: h, chroma: 24 };
        tertiary = { hue: h2, chroma: 32 };
        neutral = { hue: h, chroma: 10 };
        neutralVariant = { hue: h, chroma: 16 };
      } else if (variant === "expressive") {
        primary = { hue: h, chroma: 40 };
        secondary = { hue: h, chroma: 24 };
        tertiary = { hue: h2, chroma: 32 };
        neutral = { hue: h, chroma: 12 };
        neutralVariant = { hue: h, chroma: 20 };
      } else if (variant === "fidelity") {
        const pc = monetClamp(c, 20, 48);
        const sc = monetClamp(c * 0.5, 12, 24);
        primary = { hue: h, chroma: pc };
        secondary = { hue: h, chroma: sc };
        tertiary = { hue: h2, chroma: sc };
        neutral = { hue: h, chroma: 6 };
        neutralVariant = { hue: h, chroma: 8 };
      } else if (variant === "neutral") {
        primary = { hue: h, chroma: 12 };
        secondary = { hue: h, chroma: 8 };
        tertiary = { hue: h, chroma: 8 };
        neutral = { hue: h, chroma: 2 };
        neutralVariant = { hue: h, chroma: 4 };
      } else if (variant === "monochrome") {
        primary = { hue: h, chroma: 0 };
        secondary = { hue: h, chroma: 0 };
        tertiary = { hue: h, chroma: 0 };
        neutral = { hue: h, chroma: 0 };
        neutralVariant = { hue: h, chroma: 0 };
      } else {
        // "tonal_spot" plus any unrecognized variant name.
        primary = { hue: h, chroma: 36 };
        secondary = { hue: h, chroma: 16 };
        tertiary = { hue: h2, chroma: 24 };
        neutral = { hue: h, chroma: 6 };
        neutralVariant = { hue: h, chroma: 8 };
      }

      return {
        primary: primary,
        secondary: secondary,
        tertiary: tertiary,
        neutral: neutral,
        neutralVariant: neutralVariant,
        error: { hue: 25, chroma: 84 },
      };
    }

    // palette = { hue, chroma }, tone 0..100 -> "#rrggbb".
    // Memoized per (hue, chroma, tone): tone ramps re-use identical requests.
    // The map is created lazily so the script body performs no allocation at load.
    function monetToneOf(palette, tone) {
      if (MONET_STATE.tones === null) {
        MONET_STATE.tones = new Map();
      }
      const cache = MONET_STATE.tones;
      const key = palette.hue + "|" + palette.chroma + "|" + tone;
      const hit = cache.get(key);
      if (hit !== undefined) {
        return hit;
      }
      const hex = monetHexOf(monetHctToSrgb(palette.hue, palette.chroma, tone));
      if (cache.size >= 16384) {
        cache.clear();
      }
      cache.set(key, hex);
      return hex;
    }

    // Target relative luminance of each text role in the light / dark scheme.
    const WP_TEXT_ROLE_TARGET = [
      ['primary', 0.030, 0.860],
      ['secondary', 0.070, 0.700],
      ['tertiary', 0.120, 0.560],
      ['caption', 0.180, 0.440],
      ['dimmed', 0.260, 0.340],
    ];

    // -------------------------------------------------------- text colour model

    /** The five text roles of the DSH theme and the tokens each one owns. */
    const COLOR_ROLES = ['primary', 'secondary', 'tertiary', 'caption', 'dimmed'];
    const COLOR_ROLE_TOKENS = {
      primary: ['--dsw-alias-label-primary'],
      secondary: ['--dsw-alias-label-secondary'],
      tertiary: ['--dsw-alias-label-tertiary'],
      caption: ['--dsw-alias-label-caption'],
      dimmed: ['--dsw-alias-label-dimmed', '--dsw-alias-label-primary-dimmed'],
    };
    /** Source name of the theme override layer this plugin owns. */
    const THEME_LAYER_SOURCE = 'font-studio-text';
    const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
    const STATE_TIMEOUT_MS = 8000;
    /** Shown by the colour pickers while a role still follows the theme default. */
    const OFFICIAL_FALLBACK = {
      light: { primary: '#1f2329', secondary: '#4e5969', tertiary: '#6b7280', caption: '#86909c', dimmed: '#a9aeb8' },
      dark: { primary: '#f2f3f5', secondary: '#c9cdd4', tertiary: '#86909c', caption: '#6b7280', dimmed: '#4e5969' },
    };

    // ---------------------------------------------------------------- locale

    const ZH = {
      'nav.label': '字体工作室',
      'intro.title': '字体工作室',
      'intro.description': '分别设置正文、代码与终端的字体族和字号，以及五级文字颜色；改动即时生效，无需重启。',
      'intro.resetAll': '全部恢复默认',
      'intro.resetAllHint': '把三个角色的字体族恢复为系统默认，字号恢复为 14 / 11 / 13 px。',
      'preview.title': '实时预览',
      'preview.caption': '预览按当前设置渲染，任何改动都会立刻反映在这里。',
      'preview.text.label': '正文',
      'preview.code.label': '代码',
      'preview.terminal.label': '终端',
      'preview.text.sample': '字体的选择决定了阅读的语气。The quick brown fox jumps over the lazy dog，0123456789。',
      'preview.code.sample': 'const greeting = (name) => `你好, ${name}`;\nfor (const ch of greeting("世界")) console.log(ch);',
      'preview.terminal.sample': '$ dsh status\n● 字体工作室已就绪 · 3 roles ready\n$ _',
      'preview.fallback': '系统默认',
      'role.text.title': '正文',
      'role.text.description': '会话正文、说明文字与大多数界面文本。',
      'role.code.title': '代码',
      'role.code.description': '代码块、行内代码与工具输出。',
      'role.terminal.title': '终端',
      'role.terminal.description': '侧栏终端里的等宽文本。',
      'role.family': '字体族',
      'role.text.family': '正文字体族',
      'role.code.family': '代码字体族',
      'role.terminal.family': '终端字体族',
      'role.size': '字号',
      'role.range': '可选 {min}–{max} px，默认 {default}',
      'role.reset': '恢复默认',
      'role.resetFor': '恢复{role}默认设置',
      'role.increase': '增大字号',
      'role.decrease': '减小字号',
      'role.increaseFor': '增大{role}字号',
      'role.decreaseFor': '减小{role}字号',
      'family.default': '系统默认（不指定）',
      'family.search': '搜索本机字体',
      'family.custom': '使用自定义字体“{name}”',
      'family.empty': '没有匹配的字体',
      'family.count': '共 {count} 个字体，列表已显示前 {shown} 个，输入关键字可缩小范围。',
      'font.loading': '正在读取本机字体…',
      'font.error': '读取本机字体失败：{message}',
      'font.errorStatus': '字体服务返回状态码 {status}。',
      'font.errorFormat': '字体服务的响应格式不正确。',
      'font.errorNetwork': '字体服务暂时无法连接。',
      'theme.timeout': '读取本机字体超时，请重试。',
      'font.retry': '重试',
      'font.emptyList': '没有读到本机字体，仍可手动输入字体名。',
      'font.loaded': '已读取 {count} 个本机字体。',
      'theme.pending': '正在连接主题服务…',
      'theme.unavailable': '主题服务尚未就绪，字体与字号控件暂时禁用；就绪后会自动恢复。',
      'notice.themeUnavailable': '主题服务还没就绪，请稍后再试。',
      'notice.familyFailed': '设置字体失败：{message}',
      'notice.sizeFailed': '设置字号失败：{message}',
      'notice.resetDone': '已恢复默认设置。',
      'notice.resetRoleDone': '已恢复{role}的默认设置。',
      'error.unknown': '操作未完成，请重试。',
      'notice.dismiss': '关闭提示',
      'footer.storage': '字体与字号写入 DSH 的主题设置，停用或卸载本插件后依然保留。',
      'footer.source': '字体名称由本机插件路由读取系统字体列表，不联网、不外发。',
      'footer.colors': '文字颜色设置保存在 ~/.dsh-font-studio/state.json，由本机插件读写，不联网。',
      'color.title': '文字颜色',
      'color.description': '五级文字颜色对应界面里的 --dsw-alias-label-* 令牌，改完立即应用到整个界面。',
      'color.loading': '正在读取文字颜色设置…',
      'color.loadFailed': '读取文字颜色设置失败：{message}',
      'color.saveFailed': '保存文字颜色设置失败：{message}',
      'color.retry': '重试',
      'color.reset': '恢复默认颜色',
      'color.resetHint': '清空五级文字颜色的手动设置，回到主题默认。',
      'color.resetDone': '已恢复默认文字颜色。',
      'color.darkSeparate': '深色单独设置',
      'color.darkSeparateHint': '为浅色和深色主题各配一套颜色；关闭时同一颜色用于两种主题。',
      'color.monet': '从壁纸莫奈取色',
      'color.monetHint': '读取当前壁纸的主色，自动生成五级文字颜色。',
      'color.variant': '取色方案',
      'color.variant.tonal_spot': '标准取色',
      'color.variant.vibrant': '鲜活',
      'color.variant.expressive': '表现力',
      'color.variant.fidelity': '还原',
      'color.variant.neutral': '中性',
      'color.variant.monochrome': '单色',
      'color.monet.sampling': '正在从壁纸取色…',
      'color.monet.ready': '已从壁纸「{title}」取色。',
      'color.monet.readyUntitled': '已从当前壁纸取色。',
      'color.monet.unavailable': '无法从壁纸取色：{reason}',
      'color.monet.error': '从壁纸取色失败，请重试或改用手动颜色。',
      'color.monet.retry': '重新取色',
      'color.reason.no-selection': '壁纸引擎里还没有选中的壁纸。',
      'color.reason.not-in-inventory': '选中的壁纸不在壁纸引擎的清单里。',
      'color.reason.image-missing': '壁纸的预览图或文件已不存在。',
      'color.reason.unknown': '原因未知。',
      'color.locked': '已开启从壁纸取色，手动颜色被锁定；关闭开关后可手动设置。',
      'color.mode.light': '浅色主题',
      'color.mode.dark': '深色主题',
      'color.picker': '{role} · {mode}',
      'color.role.primary': '主要文字',
      'color.role.secondary': '次要文字',
      'color.role.tertiary': '三级文字',
      'color.role.caption': '说明文字',
      'color.role.dimmed': '弱化文字',
      'unit.px': 'px',
    };

    const EN = {
      'nav.label': 'Font Studio',
      'intro.title': 'Font Studio',
      'intro.description': 'Set font family and size for body text, code and the terminal, and tune the five text colours. Changes apply instantly, no restart needed.',
      'intro.resetAll': 'Reset all',
      'intro.resetAllHint': 'Puts all three roles back on the system font at 14 / 11 / 13 px.',
      'preview.title': 'Live preview',
      'preview.caption': 'The preview renders with your current settings and updates as you change them.',
      'preview.text.label': 'Body',
      'preview.code.label': 'Code',
      'preview.terminal.label': 'Terminal',
      'preview.text.sample': 'Typography sets the tone of reading. The quick brown fox jumps over the lazy dog — 0123456789.',
      'preview.code.sample': 'const greeting = (name) => `Hello, ${name}`;\nfor (const ch of greeting("world")) console.log(ch);',
      'preview.terminal.sample': '$ dsh status\n● Font Studio ready · 3 roles ready\n$ _',
      'preview.fallback': 'System default',
      'role.text.title': 'Body text',
      'role.text.description': 'Conversation text, captions and most interface copy.',
      'role.code.title': 'Code',
      'role.code.description': 'Code blocks, inline code and tool output.',
      'role.terminal.title': 'Terminal',
      'role.terminal.description': 'Monospace text inside the sidebar terminal.',
      'role.family': 'Family',
      'role.text.family': 'Body text family',
      'role.code.family': 'Code family',
      'role.terminal.family': 'Terminal family',
      'role.size': 'Size',
      'role.range': '{min}–{max} px available, default {default}',
      'role.reset': 'Reset',
      'role.resetFor': 'Reset {role} to defaults',
      'role.increase': 'Increase font size',
      'role.decrease': 'Decrease font size',
      'role.increaseFor': 'Increase {role} font size',
      'role.decreaseFor': 'Decrease {role} font size',
      'family.default': 'System default (none)',
      'family.search': 'Search local fonts',
      'family.custom': 'Use custom family “{name}”',
      'family.empty': 'No matching font',
      'family.count': '{count} fonts, showing the first {shown}. Type to narrow the list.',
      'font.loading': 'Reading local fonts…',
      'font.error': 'Could not read local fonts: {message}',
      'font.errorStatus': 'The font service returned status {status}.',
      'font.errorFormat': 'The font service returned an unexpected payload.',
      'font.errorNetwork': 'The font service could not be reached.',
      'font.retry': 'Retry',
      'theme.timeout': 'Reading local fonts timed out — try again.',
      'font.emptyList': 'No local font was found; you can still type a family name.',
      'font.loaded': 'Loaded {count} local fonts.',
      'theme.pending': 'Connecting to the theme service…',
      'theme.unavailable': 'The theme service is not available yet, so the font controls are disabled. They enable themselves once it is ready.',
      'notice.themeUnavailable': 'The theme service is not ready yet — try again in a moment.',
      'notice.familyFailed': 'Could not set the family: {message}',
      'notice.sizeFailed': 'Could not set the size: {message}',
      'notice.resetDone': 'Defaults restored.',
      'notice.resetRoleDone': 'Restored the defaults for {role}.',
      'error.unknown': 'The action did not complete — try again.',
      'notice.dismiss': 'Dismiss notice',
      'footer.storage': 'Family and size are written to the DSH theme settings, so they survive disabling or removing this plugin.',
      'footer.source': 'Font names come from a local plugin route that reads the system font list. Nothing is sent over the network.',
      'footer.colors': 'Text colour settings live in ~/.dsh-font-studio/state.json and are read and written by the local plugin only.',
      'color.title': 'Text colours',
      'color.description': 'The five text colours map to the --dsw-alias-label-* tokens and apply to the whole interface immediately.',
      'color.loading': 'Reading text colour settings…',
      'color.loadFailed': 'Could not read the text colour settings: {message}',
      'color.saveFailed': 'Could not save the text colour settings: {message}',
      'color.retry': 'Retry',
      'color.reset': 'Reset colours',
      'color.resetHint': 'Clears the manual colours for all five roles and returns to the theme defaults.',
      'color.resetDone': 'Text colours restored to defaults.',
      'color.darkSeparate': 'Separate dark colours',
      'color.darkSeparateHint': 'Give the light and dark themes their own colours; when off, one colour is used for both.',
      'color.monet': 'Monet colours from wallpaper',
      'color.monetHint': 'Reads the dominant colour of the current wallpaper and derives the five text colours from it.',
      'color.variant': 'Palette style',
      'color.variant.tonal_spot': 'Tonal spot',
      'color.variant.vibrant': 'Vibrant',
      'color.variant.expressive': 'Expressive',
      'color.variant.fidelity': 'Fidelity',
      'color.variant.neutral': 'Neutral',
      'color.variant.monochrome': 'Monochrome',
      'color.monet.sampling': 'Sampling the wallpaper…',
      'color.monet.ready': 'Colours taken from “{title}”.',
      'color.monet.readyUntitled': 'Colours taken from the current wallpaper.',
      'color.monet.unavailable': 'Cannot sample the wallpaper: {reason}',
      'color.monet.error': 'Sampling the wallpaper failed — retry or pick colours manually.',
      'color.monet.retry': 'Sample again',
      'color.reason.no-selection': 'the wallpaper engine has no wallpaper selected.',
      'color.reason.not-in-inventory': 'the selected wallpaper is not in the wallpaper engine inventory.',
      'color.reason.image-missing': 'the preview image or file of the wallpaper is missing.',
      'color.reason.unknown': 'unknown reason.',
      'color.locked': 'Wallpaper colouring is on, so manual colours are locked. Turn the switch off to pick colours yourself.',
      'color.mode.light': 'Light theme',
      'color.mode.dark': 'Dark theme',
      'color.picker': '{role} · {mode}',
      'color.role.primary': 'Primary text',
      'color.role.secondary': 'Secondary text',
      'color.role.tertiary': 'Tertiary text',
      'color.role.caption': 'Caption text',
      'color.role.dimmed': 'Dimmed text',
      'unit.px': 'px',
    };

    // ----------------------------------------------------------------- utils

    function messageOf(error) {
      if (error instanceof Error && error.message) return error.message;
      if (typeof error === 'string' && error) return error;
      return String(error);
    }

    /** Marks a copy string as already localized, so the fetch handler keeps it verbatim. */
    function fail(message) {
      const error = new Error(message);
      error.localized = true;
      return error;
    }

    function toInt(value) {
      const number = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(number)) return null;
      return Math.round(number);
    }

    function clampSize(role, px) {
      const spec = SPECS[role];
      if (spec === undefined) return null;
      const number = toInt(px);
      if (number === null) return spec.default;
      if (number < spec.min) return spec.min;
      if (number > spec.max) return spec.max;
      return number;
    }

    /**
     * What Enter should pick after the user has typed a query: the first real
     * font match, else the custom "use this name" entry. Only an empty query
     * keeps the highlight on the synthetic system-default entry.
     */
    function activeIndexForQuery(list, rawQuery) {
      const trimmed = typeof rawQuery === 'string' ? rawQuery.trim() : '';
      if (trimmed === '') return 0;
      let custom = 0;
      for (let i = 0; i < list.length; i += 1) {
        if (list[i].kind === 'font') return i;
        if (list[i].kind === 'custom') custom = i;
      }
      return custom;
    }

    /**
     * Options shown for a query: the system-default entry first, then a custom
     * "use this name" entry when the query is not an exact font, then matches.
     */
    function buildEntries(query, fonts, t) {
      const list = [{ kind: 'default', label: t('family.default'), value: '', preview: '' }];
      const trimmed = typeof query === 'string' ? query.trim() : '';
      const lowered = trimmed.toLowerCase();
      if (trimmed !== '') {
        let exact = false;
        for (let i = 0; i < fonts.length; i += 1) {
          if (fonts[i].toLowerCase() === lowered) {
            exact = true;
            break;
          }
        }
        if (!exact) {
          list.push({ kind: 'custom', label: t('family.custom', { name: trimmed }), value: trimmed, preview: '' });
        }
      }
      const filtered = [];
      for (let i = 0; i < fonts.length; i += 1) {
        const name = fonts[i];
        if (lowered === '' || name.toLowerCase().indexOf(lowered) !== -1) filtered.push(name);
      }
      for (let i = 0; i < filtered.length && i < MAX_VISIBLE_FONTS; i += 1) {
        list.push({ kind: 'font', label: filtered[i], value: filtered[i], preview: filtered[i] });
      }
      return { list: list, total: filtered.length };
    }

    /** Theme stores normalized families (often quoted); the UI shows them bare. */
    function displayFamily(value) {
      if (typeof value !== 'string') return '';
      return value.replace(/"/g, '').replace(/\s+/g, ' ').trim();
    }

    function normalizeFamilyInput(value) {
      if (typeof value !== 'string') return '';
      let text = value.replace(/[\r\n\t]/g, ' ').replace(/\s+/g, ' ').trim();
      if (text === '') return '';
      if (text[0] === text[text.length - 1] && (text[0] === '"' || text[0] === "'") && text.length > 1) {
        const inner = text.slice(1, -1).trim();
        if (inner !== '') return inner;
      }
      return text;
    }

    function needsQuote(part) {
      return /[\s"'(),]/.test(part) || /[^\u0000-\u007f]/.test(part);
    }

    function cssFontStack(family, fallback) {
      const base = displayFamily(family);
      if (base === '') return fallback;
      const parts = base
        .split(',')
        .map(function (part) {
          return part.trim();
        })
        .filter(Boolean);
      if (parts.length === 0) return fallback;
      const quoted = parts.map(function (part) {
        return needsQuote(part) ? '"' + part + '"' : part;
      });
      return quoted.join(', ') + ', ' + fallback;
    }

    function normalizeFontList(raw) {
      const seen = Object.create(null);
      const list = [];
      if (!Array.isArray(raw)) return list;
      for (let i = 0; i < raw.length; i += 1) {
        const item = raw[i];
        let name = '';
        if (typeof item === 'string') name = item;
        else if (item !== null && typeof item === 'object' && typeof item.family === 'string') name = item.family;
        name = displayFamily(name);
        if (name === '') continue;
        const key = name.toLowerCase();
        if (seen[key] === true) continue;
        seen[key] = true;
        list.push(name);
      }
      try {
        const collator = new Intl.Collator(['zh-Hans', 'zh', 'en'], { sensitivity: 'base', numeric: true });
        list.sort(function (left, right) {
          return collator.compare(left, right);
        });
      } catch (error) {
        list.sort(function (left, right) {
          const a = left.toLowerCase();
          const b = right.toLowerCase();
          return a < b ? -1 : a > b ? 1 : 0;
        });
      }
      return list;
    }

    // ------------------------------------------------------------ colour helpers

    function normalizeHexColor(value) {
      if (typeof value !== 'string') return null;
      const text = value.trim().toLowerCase();
      return HEX_COLOR_RE.test(text) ? text : null;
    }

    function cloneThemeColors(source) {
      const out = {};
      if (source === null || source === undefined || typeof source !== 'object') return out;
      for (let i = 0; i < COLOR_ROLES.length; i += 1) {
        const role = COLOR_ROLES[i];
        const entry = source[role];
        if (entry === null || entry === undefined || typeof entry !== 'object') continue;
        const light = normalizeHexColor(entry.light);
        const dark = normalizeHexColor(entry.dark);
        if (light === null || dark === null) continue;
        out[role] = { light: light, dark: dark };
      }
      return out;
    }

    function clonePalette(source) {
      const out = {};
      if (source === null || source === undefined || typeof source !== 'object') return out;
      for (let i = 0; i < COLOR_ROLES.length; i += 1) {
        const role = COLOR_ROLES[i];
        const value = source[role];
        if (value === null || value === undefined || typeof value !== 'object') continue;
        out[role] = { light: String(value.light), dark: String(value.dark) };
      }
      return out;
    }

    function defaultColorState() {
      return { version: 1, themeColors: {}, themeDarkSeparate: true, textColorFromWallpaper: false, monetVariant: 'tonal_spot' };
    }

    function normalizeColorState(raw) {
      const state = defaultColorState();
      if (raw === null || raw === undefined || typeof raw !== 'object') return state;
      state.themeColors = cloneThemeColors(raw.themeColors);
      if (typeof raw.themeDarkSeparate === 'boolean') state.themeDarkSeparate = raw.themeDarkSeparate;
      if (typeof raw.textColorFromWallpaper === 'boolean') state.textColorFromWallpaper = raw.textColorFromWallpaper;
      if (typeof raw.monetVariant === 'string' && MONET_VARIANTS.indexOf(raw.monetVariant) !== -1) state.monetVariant = raw.monetVariant;
      return state;
    }

    function toHexColor(value) {
      if (typeof value !== 'string') return '';
      const text = value.trim();
      if (HEX_COLOR_RE.test(text)) return text.toLowerCase();
      const match = /^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(text);
      if (match === null) return '';
      function pad(part) {
        const number = Math.max(0, Math.min(255, parseInt(part, 10)));
        return (number < 16 ? '0' : '') + number.toString(16);
      }
      return '#' + pad(match[1]) + pad(match[2]) + pad(match[3]);
    }

    /** Reads one DSH label token off the live document; '' when unavailable. */
    function readOfficialColor(token) {
      try {
        if (typeof document === 'undefined' || document === null) return '';
        const root = document.documentElement;
        if (root === null || root === undefined) return '';
        let raw = '';
        if (typeof window !== 'undefined' && window !== null && typeof window.getComputedStyle === 'function') {
          const computed = window.getComputedStyle(root);
          if (computed !== null && computed !== undefined && typeof computed.getPropertyValue === 'function') {
            raw = String(computed.getPropertyValue(token) || '');
          }
        }
        if (raw.trim() === '' && root.style !== null && root.style !== undefined && typeof root.style.getPropertyValue === 'function') {
          raw = String(root.style.getPropertyValue(token) || '');
        }
        return toHexColor(raw);
      } catch (error) {
        return '';
      }
    }

    function cloneOfficial(source) {
      const out = { light: {}, dark: {} };
      for (let i = 0; i < COLOR_ROLES.length; i += 1) {
        const role = COLOR_ROLES[i];
        out.light[role] = String(source.light[role] || '');
        out.dark[role] = String(source.dark[role] || '');
      }
      return out;
    }

    function defaultOfficial() {
      const out = { light: {}, dark: {} };
      for (let i = 0; i < COLOR_ROLES.length; i += 1) {
        const role = COLOR_ROLES[i];
        out.light[role] = OFFICIAL_FALLBACK.light[role];
        out.dark[role] = OFFICIAL_FALLBACK.dark[role];
      }
      return out;
    }

    /** Relative luminance → HCT tone (0..100). */
    function wpTextToneOf(y) {
      const clamped = Math.max(0, Math.min(1, typeof y === 'number' && Number.isFinite(y) ? y : 0));
      return Math.round(monetLstarFromY(clamped * 100) * 100) / 100;
    }

    /**
     * Derive the whole five-role text palette from one RGB triple and a Monet
     * variant (same targets as the wallpaper engine's text colours).
     */
    function wpTextPaletteOf(rgb, variant) {
      const source = Array.isArray(rgb) && rgb.length >= 3 ? rgb : [128, 128, 128];
      const core = monetCorePaletteOf(monetSrgbToHct(source), typeof variant === 'string' ? variant : 'tonal_spot', 0);
      const byRole = {
        primary: core.primary,
        secondary: core.secondary,
        tertiary: core.tertiary,
        caption: core.neutralVariant,
        dimmed: core.neutral,
      };
      const out = {};
      for (let i = 0; i < WP_TEXT_ROLE_TARGET.length; i += 1) {
        const row = WP_TEXT_ROLE_TARGET[i];
        const entry = byRole[row[0]] || core.primary;
        out[row[0]] = {
          light: monetToneOf(entry, wpTextToneOf(row[1])),
          dark: monetToneOf(entry, wpTextToneOf(row[2])),
        };
      }
      return out;
    }

    /** Quantize RGBA pixels to a 4-bit histogram and return the modal colour. */
    function themeFollowModeColorOf(px, width, height) {
      if (!px || !width || !height) return null;
      const bins = new Map();
      let counted = 0;
      for (let i = 0; i + 3 < px.length; i += 4) {
        if (px[i + 3] < 128) continue;
        counted += 1;
        const key = ((px[i] >> 4) << 8) | ((px[i + 1] >> 4) << 4) | (px[i + 2] >> 4);
        bins.set(key, (bins.get(key) || 0) + 1);
      }
      if (counted === 0) return null;
      let bestCount = -1;
      let bestKey = -1;
      bins.forEach(function (count, key) {
        if (count > bestCount || (count === bestCount && key < bestKey)) {
          bestCount = count;
          bestKey = key;
        }
      });
      return [((bestKey >> 8) & 0xf) * 16 + 8, ((bestKey >> 4) & 0xf) * 16 + 8, (bestKey & 0xf) * 16 + 8];
    }

    /** Draw an image on a 64×64 canvas and resolve its dominant colour (or null). */
    function themeFollowDominantColorOf(url) {
      return new Promise(function (resolve) {
        function done(value) {
          resolve(value);
        }
        try {
          if (!url || typeof document === 'undefined' || typeof Image === 'undefined') {
            done(null);
            return;
          }
          const image = new Image();
          if (/^https?:\/\//i.test(url)) image.crossOrigin = 'anonymous';
          image.onload = function () {
            try {
              const canvas = document.createElement('canvas');
              canvas.width = 64;
              canvas.height = 64;
              const context = canvas.getContext && canvas.getContext('2d', { willReadFrequently: true });
              if (!context) {
                done(null);
                return;
              }
              context.drawImage(image, 0, 0, 64, 64);
              const data = context.getImageData(0, 0, 64, 64).data;
              done(themeFollowModeColorOf(data, 64, 64));
            } catch (error) {
              done(null);
            }
          };
          image.onerror = function () {
            done(null);
          };
          image.src = url;
        } catch (error) {
          done(null);
        }
      });
    }

    /** Build the theme layer payload from a {role:{light,dark}} palette. */
    function buildTokenPayload(palette) {
      const payload = {};
      for (let i = 0; i < COLOR_ROLES.length; i += 1) {
        const role = COLOR_ROLES[i];
        const value = palette[role];
        if (value === null || value === undefined) continue;
        const tokens = COLOR_ROLE_TOKENS[role];
        for (let k = 0; k < tokens.length; k += 1) {
          payload[tokens[k]] = { light: value.light, dark: value.dark };
        }
      }
      return payload;
    }

    /** GET/PUT JSON with a clear error message for non-ok responses. */
    function requestJson(url, options) {
      return Promise.resolve()
        .then(function () {
          if (typeof fetch !== 'function') throw new Error('fetch unavailable');
          return fetch(url, options);
        })
        .then(function (response) {
          if (response === undefined || response === null) throw new Error('network error');
          const ok = response.ok === true || response.status === 200;
          const parsed = typeof response.json === 'function' ? Promise.resolve().then(function () { return response.json(); }) : Promise.resolve(null);
          return parsed.then(function (payload) {
            if (!ok) {
              const detail = payload !== null && typeof payload === 'object' && typeof payload.error === 'string' && payload.error !== '' ? payload.error : 'HTTP ' + String(response.status);
              throw new Error(detail);
            }
            if (payload === null || typeof payload !== 'object' || payload.ok !== true) throw new Error('unexpected response');
            return payload;
          });
        });
    }

    // ---------------------------------------------------------------- studio

    /**
     * External store shared by every mounted control. It owns three things:
     * the theme-service handshake, the local font list, and a mirror of the
     * theme snapshot so React can subscribe to it.
     */
    function createStudio(ctx, t) {
      const listeners = new Set();

      const fontSizes = {};
      const fontFamilies = {};
      for (let i = 0; i < ROLES.length; i += 1) {
        const role = ROLES[i];
        fontSizes[role] = SPECS[role].default;
        fontFamilies[role] = '';
      }

      let theme = null;
      let themeStatus = 'pending'; // 'pending' | 'ready' | 'timeout'
      let themeUsable = false;
      let fontsState = { status: 'idle', items: [], error: '' };
      let notice = '';
      let pollTimer = 0;
      let noticeTimer = 0;
      let offThemeChange = null;
      let started = false;
      let disposed = false;

      // Text-colour state: mirrors ~/.dsh-font-studio/state.json (host-owned).
      let colorState = defaultColorState();
      let colorStatus = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
      let colorError = '';
      let monetStatus = 'idle'; // 'idle' | 'sampling' | 'ready' | 'unavailable' | 'error'
      let monetReason = '';
      let monetInfo = null;
      let monetSample = null;
      let derivedPalette = null;
      let officialPalette = defaultOfficial();
      let officialRead = false;
      let overrideDispose = null;
      let writeSeq = 0;
      let writeChain = Promise.resolve();

      function build() {
        const sizes = {};
        const families = {};
        for (let i = 0; i < ROLES.length; i += 1) {
          const role = ROLES[i];
          sizes[role] = fontSizes[role];
          families[role] = fontFamilies[role];
        }
        return {
          themeReady: theme !== null && themeStatus === 'ready' && themeUsable === true,
          themeStatus: themeStatus,
          fontSizes: sizes,
          fontFamilies: families,
          fonts: fontsState,
          colors: {
            status: colorStatus,
            error: colorError,
            themeColors: cloneThemeColors(colorState.themeColors),
            themeDarkSeparate: colorState.themeDarkSeparate,
            textColorFromWallpaper: colorState.textColorFromWallpaper,
            monetVariant: colorState.monetVariant,
            monetStatus: monetStatus,
            monetReason: monetReason,
            monetTitle: monetInfo !== null && typeof monetInfo.title === 'string' ? monetInfo.title : '',
            derived: clonePalette(derivedPalette),
          },
          officialColors: cloneOfficial(officialPalette),
          notice: notice,
        };
      }

      let current = build();

      function emit() {
        current = build();
        listeners.forEach(function (listener) {
          try {
            listener(current);
          } catch (error) {
            console.error('[font-studio] listener failed', error);
          }
        });
      }

      function getSnapshot() {
        return current;
      }

      function subscribe(listener) {
        if (typeof listener !== 'function') return function () {};
        listeners.add(listener);
        return function () {
          listeners.delete(listener);
        };
      }

      function setNotice(text) {
        notice = typeof text === 'string' ? text : '';
        if (noticeTimer !== 0) {
          clearTimeout(noticeTimer);
          noticeTimer = 0;
        }
        if (notice !== '') {
          noticeTimer = setTimeout(function () {
            noticeTimer = 0;
            if (notice === '') return;
            notice = '';
            emit();
          }, NOTICE_TTL_MS);
        }
      }

      function clearNotice() {
        if (notice === '' && noticeTimer === 0) return;
        setNotice('');
        emit();
      }

      function syncFromTheme() {
        if (theme === null) return;
        let raw = null;
        try {
          raw = typeof theme.getTheme === 'function' ? theme.getTheme() : null;
        } catch (error) {
          raw = null;
        }
        if (raw === null || typeof raw !== 'object') {
          themeUsable = false;
          emit();
          return;
        }
        themeUsable = true;
        if (officialRead === false) {
          const active = raw.active !== null && typeof raw.active === 'object' ? raw.active : null;
          const scheme = active !== null && (active.colorScheme === 'light' || active.colorScheme === 'dark') ? active.colorScheme : '';
          if (scheme !== '') {
            officialRead = true;
            for (let r = 0; r < COLOR_ROLES.length; r += 1) {
              const role = COLOR_ROLES[r];
              const tokens = COLOR_ROLE_TOKENS[role];
              for (let k = 0; k < tokens.length; k += 1) {
                const hex = readOfficialColor(tokens[k]);
                if (hex !== '') {
                  officialPalette[scheme][role] = hex;
                  break;
                }
              }
            }
          }
        }
        const sizes = raw.fontSizes !== null && typeof raw.fontSizes === 'object' ? raw.fontSizes : null;
        const families = raw.fontFamilies !== null && typeof raw.fontFamilies === 'object' ? raw.fontFamilies : null;
        for (let i = 0; i < ROLES.length; i += 1) {
          const role = ROLES[i];
          const spec = SPECS[role];
          const size = sizes === null ? null : sizes[role];
          fontSizes[role] = size === null || size === undefined ? spec.default : clampSize(role, size);
          let family = families === null ? '' : families[role];
          if (Array.isArray(family)) family = family.join(', ');
          fontFamilies[role] = typeof family === 'string' ? family : '';
        }
        emit();
      }

      function attachTheme(candidate) {
        if (theme !== null || disposed) return;
        theme = candidate;
        themeStatus = 'ready';
        try {
          if (typeof ctx.on === 'function') {
            const off = ctx.on('theme/change', function () {
              syncFromTheme();
            });
            if (typeof off === 'function') offThemeChange = off;
          }
        } catch (error) {
          console.error('[font-studio] could not subscribe to theme/change', error);
        }
        syncFromTheme();
        applyColors();
      }

      function pollOnce() {
        pollTimer = 0;
        if (disposed || theme !== null) return;
        let candidate;
        try {
          candidate = ctx.get('theme');
        } catch (error) {
          candidate = undefined;
        }
        if (candidate !== undefined && candidate !== null && typeof candidate === 'object' && typeof candidate.getTheme === 'function') {
          attachTheme(candidate);
          return;
        }
        if (themeStatus !== 'timeout') {
          themeStatus = 'timeout';
          emit();
        }
        pollTimer = setTimeout(pollOnce, THEME_SLOW_POLL_MS);
      }

      function schedulePoll(delay) {
        if (disposed || theme !== null || pollTimer !== 0) return;
        pollTimer = setTimeout(pollOnce, delay);
      }

      let pollDeadline = 0;

      function pollWithBudget() {
        pollTimer = 0;
        if (disposed || theme !== null) return;
        let candidate;
        try {
          candidate = ctx.get('theme');
        } catch (error) {
          candidate = undefined;
        }
        if (candidate !== undefined && candidate !== null && typeof candidate === 'object' && typeof candidate.getTheme === 'function') {
          attachTheme(candidate);
          return;
        }
        if (Date.now() >= pollDeadline) {
          if (themeStatus !== 'timeout') {
            themeStatus = 'timeout';
            emit();
          }
          pollTimer = setTimeout(pollOnce, THEME_SLOW_POLL_MS);
          return;
        }
        pollTimer = setTimeout(pollWithBudget, THEME_POLL_MS);
      }

      function loadFonts(force) {
        if (disposed) return Promise.resolve(fontsState);
        if (fontsState.status === 'loading') return Promise.resolve(fontsState);
        if (fontsState.status === 'ready' && force !== true) return Promise.resolve(fontsState);
        fontsState = { status: 'loading', items: fontsState.items, error: '' };
        emit();

        let aborter = null;
        let timer = 0;
        if (typeof AbortController === 'function') {
          try {
            aborter = new AbortController();
          } catch (error) {
            aborter = null;
          }
        }
        if (aborter !== null) {
          timer = setTimeout(function () {
            try {
              aborter.abort();
            } catch (error) {
              /* ignore */
            }
          }, FONT_FETCH_TIMEOUT_MS);
        }

        return Promise.resolve()
          .then(function () {
            if (typeof fetch !== 'function') throw fail(t('font.errorNetwork'));
            return fetch(FONTS_ROUTE, {
              method: 'GET',
              credentials: 'same-origin',
              headers: { Accept: 'application/json' },
              signal: aborter === null ? undefined : aborter.signal,
            });
          })
          .then(function (response) {
            if (response === undefined || response === null) throw fail(t('font.errorNetwork'));
            if (response.ok !== true && response.status !== 200) {
              const status = toInt(response.status);
              throw fail(status === null ? t('font.errorFormat') : t('font.errorStatus', { status: String(status) }));
            }
            return typeof response.json === 'function' ? response.json() : null;
          })
          .then(function (payload) {
            if (payload === null || typeof payload !== 'object') throw fail(t('font.errorFormat'));
            if (payload.ok !== true) throw fail(t('font.errorFormat'));
            const items = normalizeFontList(payload.fonts);
            fontsState = { status: 'ready', items: items, error: '' };
            emit();
            return fontsState;
          })
          .catch(function (error) {
            const aborted = error !== null && typeof error === 'object' && error.name === 'AbortError';
            const localized = error !== null && typeof error === 'object' && error.localized === true;
            const message = aborted ? t('theme.timeout') : localized ? messageOf(error) : t('font.errorNetwork');
            fontsState = { status: 'error', items: fontsState.items, error: message };
            emit();
            return fontsState;
          })
          .then(function (result) {
            if (timer !== 0) clearTimeout(timer);
            return result;
          });
      }

      function setFontSize(role, px) {
        if (SPECS[role] === undefined) return false;
        if (theme === null) {
          setNotice(t('notice.themeUnavailable'));
          emit();
          return false;
        }
        const value = clampSize(role, px);
        if (value === null) return false;
        if (fontSizes[role] === value) return true;
        fontSizes[role] = value;
        try {
          theme.setFontSize(role, value);
          syncFromTheme();
          return true;
        } catch (error) {
          setNotice(t('notice.sizeFailed', { message: t('error.unknown') }));
          syncFromTheme();
          return false;
        }
      }

      function setFontFamily(role, value) {
        if (SPECS[role] === undefined) return false;
        if (theme === null) {
          setNotice(t('notice.themeUnavailable'));
          emit();
          return false;
        }
        const normalized = normalizeFamilyInput(value);
        if (displayFamily(fontFamilies[role]) === normalized && (normalized !== '' || fontFamilies[role] === '')) {
          return true;
        }
        fontFamilies[role] = normalized;
        try {
          theme.setFontFamily(role, normalized);
          syncFromTheme();
          return true;
        } catch (error) {
          setNotice(t('notice.familyFailed', { message: t('error.unknown') }));
          syncFromTheme();
          return false;
        }
      }

      function resetRole(role) {
        if (SPECS[role] === undefined) return;
        if (theme === null) {
          setNotice(t('notice.themeUnavailable'));
          emit();
          return;
        }
        if (fontFamilies[role] !== '') setFontFamily(role, '');
        if (fontSizes[role] !== SPECS[role].default) setFontSize(role, SPECS[role].default);
        setNotice(t('notice.resetRoleDone', { role: t('role.' + role + '.title') }));
        emit();
      }

      function resetAll() {
        if (theme === null) {
          setNotice(t('notice.themeUnavailable'));
          emit();
          return;
        }
        for (let i = 0; i < ROLES.length; i += 1) {
          const role = ROLES[i];
          if (fontFamilies[role] !== '') setFontFamily(role, '');
          if (fontSizes[role] !== SPECS[role].default) setFontSize(role, SPECS[role].default);
        }
        setNotice(t('notice.resetDone'));
        emit();
      }

      // ------------------------------------------------------- text colours

      function patchState(patch) {
        colorState = {
          version: 1,
          themeColors: patch.themeColors !== undefined ? patch.themeColors : colorState.themeColors,
          themeDarkSeparate: patch.themeDarkSeparate !== undefined ? patch.themeDarkSeparate : colorState.themeDarkSeparate,
          textColorFromWallpaper: patch.textColorFromWallpaper !== undefined ? patch.textColorFromWallpaper : colorState.textColorFromWallpaper,
          monetVariant: patch.monetVariant !== undefined ? patch.monetVariant : colorState.monetVariant,
        };
      }

      function manualPalette() {
        const out = {};
        for (let i = 0; i < COLOR_ROLES.length; i += 1) {
          const role = COLOR_ROLES[i];
          const entry = colorState.themeColors[role];
          const light = entry !== undefined && typeof entry.light === 'string' && entry.light !== '' ? entry.light : officialPalette.light[role];
          const dark = entry !== undefined && typeof entry.dark === 'string' && entry.dark !== '' ? entry.dark : officialPalette.dark[role];
          out[role] = { light: light, dark: dark };
        }
        return out;
      }

      function releaseOverride() {
        if (overrideDispose === null) return;
        const disposeLayer = overrideDispose;
        overrideDispose = null;
        try {
          disposeLayer();
        } catch (error) {
          /* ignore */
        }
      }

      /**
       * Push the current colour choice into the theme service. Manual colours
       * win only while the Monet switch is off; with Monet on the palette is
       * derived from the wallpaper's dominant colour and re-derived whenever
       * the variant changes.
       */
      function applyColors() {
        if (theme === null || disposed) return;
        let payload = null;
        try {
          if (colorState.textColorFromWallpaper === true) {
            if (derivedPalette !== null) payload = buildTokenPayload(derivedPalette);
          } else {
            let hasManual = false;
            for (let i = 0; i < COLOR_ROLES.length; i += 1) {
              if (colorState.themeColors[COLOR_ROLES[i]] !== undefined) {
                hasManual = true;
                break;
              }
            }
            if (hasManual) payload = buildTokenPayload(manualPalette());
          }
          if (payload === null) {
            releaseOverride();
            return;
          }
          if (typeof theme.overrideTokens !== 'function') return;
          const disposeLayer = theme.overrideTokens(THEME_LAYER_SOURCE, payload);
          if (typeof disposeLayer === 'function') overrideDispose = disposeLayer;
        } catch (error) {
          console.error('[font-studio] could not apply text colours', error);
        }
      }

      function putState() {
        writeSeq += 1;
        const seq = writeSeq;
        const body = JSON.stringify({
          version: 1,
          themeColors: colorState.themeColors,
          themeDarkSeparate: colorState.themeDarkSeparate,
          textColorFromWallpaper: colorState.textColorFromWallpaper,
          monetVariant: colorState.monetVariant,
        });
        writeChain = writeChain
          .then(function () {
            return requestJson(STATE_ROUTE, {
              method: 'PUT',
              credentials: 'same-origin',
              headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
              body: body,
            });
          })
          .then(function (payload) {
            if (disposed || seq !== writeSeq) return;
            colorState = normalizeColorState(payload.state);
            emit();
          })
          .catch(function (error) {
            if (disposed || seq !== writeSeq) return;
            setNotice(t('color.saveFailed', { message: messageOf(error) }));
            emit();
            loadState(true);
          });
        return writeChain;
      }

      function commitColors() {
        emit();
        applyColors();
        return putState();
      }

      function loadState(force) {
        if (disposed) return Promise.resolve(colorState);
        if (colorStatus === 'loading') return Promise.resolve(colorState);
        if (colorStatus === 'ready' && force !== true) return Promise.resolve(colorState);
        colorStatus = 'loading';
        colorError = '';
        emit();
        return requestJson(STATE_ROUTE, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        })
          .then(function (payload) {
            if (disposed) return;
            colorState = normalizeColorState(payload.state);
            colorStatus = 'ready';
            colorError = '';
            emit();
            applyColors();
            if (colorState.textColorFromWallpaper === true) refreshMonet();
          })
          .catch(function (error) {
            if (disposed) return;
            colorStatus = 'error';
            colorError = messageOf(error);
            emit();
          });
      }

      /**
       * Ask the host which wallpaper is selected, then sample its preview in
       * a 64x64 canvas and derive the five role colours from the dominant one.
       */
      function refreshMonet() {
        if (disposed) return Promise.resolve();
        if (colorState.textColorFromWallpaper !== true) return Promise.resolve();
        monetStatus = 'sampling';
        monetReason = '';
        emit();
        return requestJson(WALLPAPER_ROUTE, {
          method: 'GET',
          credentials: 'same-origin',
          headers: { Accept: 'application/json' },
        })
          .then(function (payload) {
            if (disposed) return;
            if (payload.available !== true) {
              monetStatus = 'unavailable';
              monetReason = typeof payload.reason === 'string' ? payload.reason : 'unknown';
              monetInfo = {
                id: payload.id !== undefined && payload.id !== null ? String(payload.id) : '',
                title: typeof payload.title === 'string' ? payload.title : '',
              };
              monetSample = null;
              derivedPalette = null;
              emit();
              applyColors();
              return;
            }
            monetInfo = {
              id: payload.id !== undefined && payload.id !== null ? String(payload.id) : '',
              title: typeof payload.title === 'string' ? payload.title : '',
            };
            const imageUrl = typeof payload.imageUrl === 'string' && payload.imageUrl !== '' ? payload.imageUrl : WALLPAPER_IMAGE_ROUTE;
            const rev = payload.rev !== undefined && payload.rev !== null ? String(payload.rev) : '';
            const url = rev === '' ? imageUrl : imageUrl + (imageUrl.indexOf('?') === -1 ? '?rev=' : '&rev=') + encodeURIComponent(rev);
            return themeFollowDominantColorOf(url).then(function (rgb) {
              if (disposed) return;
              if (rgb === null) {
                monetStatus = 'error';
                monetReason = 'sample-failed';
                monetSample = null;
                derivedPalette = null;
                emit();
                applyColors();
                return;
              }
              monetSample = { rgb: rgb };
              derivedPalette = wpTextPaletteOf(rgb, colorState.monetVariant);
              monetStatus = 'ready';
              monetReason = '';
              emit();
              applyColors();
            });
          })
          .catch(function () {
            if (disposed) return;
            monetStatus = 'error';
            monetReason = 'request-failed';
            monetSample = null;
            derivedPalette = null;
            emit();
            applyColors();
          });
      }

      function setColor(role, mode, hex) {
        if (COLOR_ROLES.indexOf(role) === -1) return false;
        if (mode !== 'light' && mode !== 'dark') return false;
        if (colorStatus !== 'ready') return false;
        if (colorState.textColorFromWallpaper === true) return false;
        const value = normalizeHexColor(hex);
        if (value === null) return false;
        const next = cloneThemeColors(colorState.themeColors);
        const current = next[role] || { light: officialPalette.light[role], dark: officialPalette.dark[role] };
        if (colorState.themeDarkSeparate === true) {
          const entry = { light: current.light, dark: current.dark };
          entry[mode] = value;
          next[role] = entry;
        } else {
          next[role] = { light: value, dark: value };
        }
        patchState({ themeColors: next });
        commitColors();
        return true;
      }

      function setThemeDarkSeparate(value) {
        if (colorStatus !== 'ready') return false;
        const nextFlag = value === true;
        if (colorState.themeDarkSeparate === nextFlag) return true;
        const next = cloneThemeColors(colorState.themeColors);
        if (!nextFlag) {
          for (let i = 0; i < COLOR_ROLES.length; i += 1) {
            const role = COLOR_ROLES[i];
            const entry = next[role];
            if (entry === undefined) continue;
            const single = entry.light || entry.dark;
            next[role] = { light: single, dark: single };
          }
        }
        patchState({ themeDarkSeparate: nextFlag, themeColors: next });
        commitColors();
        return true;
      }

      function setTextColorFromWallpaper(value) {
        if (colorStatus !== 'ready') return false;
        const nextFlag = value === true;
        if (colorState.textColorFromWallpaper === nextFlag) return true;
        patchState({ textColorFromWallpaper: nextFlag });
        if (!nextFlag) {
          monetStatus = 'idle';
          monetReason = '';
          monetSample = null;
          derivedPalette = null;
        }
        emit();
        applyColors();
        putState();
        if (nextFlag) refreshMonet();
        return true;
      }

      function setMonetVariant(value) {
        if (colorStatus !== 'ready') return false;
        if (MONET_VARIANTS.indexOf(value) === -1) return false;
        if (colorState.monetVariant === value) return true;
        patchState({ monetVariant: value });
        if (colorState.textColorFromWallpaper === true && monetSample !== null) {
          derivedPalette = wpTextPaletteOf(monetSample.rgb, value);
          monetStatus = 'ready';
        }
        commitColors();
        return true;
      }

      function resetColors() {
        if (colorStatus !== 'ready') return false;
        if (colorState.textColorFromWallpaper === true) return false;
        patchState({ themeColors: {} });
        setNotice(t('color.resetDone'));
        commitColors();
        return true;
      }

      function start() {
        if (disposed) return;
        if (!started) {
          started = true;
          pollDeadline = Date.now() + THEME_POLL_BUDGET_MS;
          pollWithBudget();
          if (colorStatus === 'idle') loadState(false);
        }
        if (fontsState.status === 'idle') loadFonts(false);
      }

      function dispose() {
        disposed = true;
        releaseOverride();
        if (pollTimer !== 0) {
          clearTimeout(pollTimer);
          pollTimer = 0;
        }
        if (noticeTimer !== 0) {
          clearTimeout(noticeTimer);
          noticeTimer = 0;
        }
        if (offThemeChange !== null) {
          try {
            offThemeChange();
          } catch (error) {
            /* ignore */
          }
          offThemeChange = null;
        }
        theme = null;
        listeners.clear();
      }

      return {
        getSnapshot: getSnapshot,
        subscribe: subscribe,
        start: start,
        loadFonts: loadFonts,
        setFontSize: setFontSize,
        setFontFamily: setFontFamily,
        resetRole: resetRole,
        resetAll: resetAll,
        clearNotice: clearNotice,
        dispose: dispose,
        loadState: loadState,
        refreshMonet: refreshMonet,
        setColor: setColor,
        setThemeDarkSeparate: setThemeDarkSeparate,
        setTextColorFromWallpaper: setTextColorFromWallpaper,
        setMonetVariant: setMonetVariant,
        resetColors: resetColors,
      };
    }

    // ----------------------------------------------------------- components

    let idSeed = 0;

    function nextId(prefix) {
      idSeed += 1;
      return 'fs-' + prefix + '-' + String(idSeed);
    }

    function useStudio(studio) {
      const [snap, setSnap] = useState(function () {
        return studio.getSnapshot();
      });
      useEffect(
        function () {
          const unsubscribe = studio.subscribe(setSnap);
          setSnap(studio.getSnapshot());
          studio.start();
          return unsubscribe;
        },
        [studio]
      );
      return snap;
    }

    function Mark(props) {
      const size = props !== null && props !== undefined && typeof props.size === 'number' ? props.size : 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          'aria-hidden': true,
          focusable: false,
          style: { display: 'block' },
        },
        h('path', {
          d: 'M4 19.4 8.3 6.6 12.6 19.4',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
        }),
        h('path', {
          d: 'M5.9 15.1 H11',
          stroke: 'currentColor',
          strokeWidth: 2,
          strokeLinecap: 'round',
        }),
        h('circle', { cx: 17, cy: 15.4, r: 3.1, stroke: 'currentColor', strokeWidth: 1.8 }),
        h('path', {
          d: 'M20.1 12.3 V19.4',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
        })
      );
    }

    function SectionIcon(iconProps) {
      const size = iconProps !== null && iconProps !== undefined && typeof iconProps.size === 'number' ? iconProps.size : 16;
      const active = iconProps !== null && iconProps !== undefined && iconProps.active === true;
      return h(
        'span',
        {
          className: 'fs-nav-icon',
          style: { opacity: active ? 1 : 0.75, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
        },
        h(Mark, { size: size })
      );
    }

    function Banner(props) {
      const t = props.t;
      const tone = props.tone === 'error' ? ' fs-banner-error' : '';
      return h(
        'div',
        {
          className: 'fs-banner' + tone,
          role: props.tone === 'error' ? 'alert' : 'status',
        },
        h('span', { className: 'fs-banner-text' }, props.message),
        props.actionLabel !== undefined && props.onAction !== undefined
          ? h(
              'button',
              { type: 'button', className: 'fs-banner-action', onClick: props.onAction },
              props.actionLabel
            )
          : null,
        props.onDismiss !== undefined
          ? h(
              'button',
              {
                type: 'button',
                className: 'fs-banner-close',
                'aria-label': t('notice.dismiss'),
                title: t('notice.dismiss'),
                onClick: props.onDismiss,
              },
              '×'
            )
          : null
      );
    }

    function PreviewCard(props) {
      const t = props.t;
      const snap = props.snap;
      const items = ROLES.map(function (role) {
        const family = displayFamily(snap.fontFamilies[role]);
        return h(
          'div',
          { className: 'fs-preview-item', key: role },
          h(
            'div',
            { className: 'fs-preview-meta' },
            h('span', { className: 'fs-preview-role' }, t('preview.' + role + '.label')),
            h('span', { className: 'fs-preview-dot', 'aria-hidden': true }, '·'),
            h('span', { className: 'fs-preview-family', title: family === '' ? t('preview.fallback') : family }, family === '' ? t('preview.fallback') : family),
            h('span', { className: 'fs-preview-dot', 'aria-hidden': true }, '·'),
            h('span', { className: 'fs-preview-size' }, String(snap.fontSizes[role]) + ' ' + t('unit.px'))
          ),
          h(
            'div',
            {
              className: 'fs-preview-sample fs-preview-sample-' + role,
              style: {
                fontFamily: cssFontStack(snap.fontFamilies[role], RENDER_FALLBACK[role]),
                fontSize: String(snap.fontSizes[role]) + 'px',
              },
            },
            t('preview.' + role + '.sample')
          )
        );
      });
      return h(
        'section',
        { className: 'fs-preview', 'aria-label': t('preview.title') },
        h(
          'div',
          { className: 'fs-preview-head' },
          h('div', { className: 'fs-preview-title' }, t('preview.title')),
          h('div', { className: 'fs-preview-caption' }, t('preview.caption'))
        ),
        h('div', { className: 'fs-preview-list' }, items)
      );
    }

    function FamilyField(props) {
      const t = props.t;
      const role = props.role;
      const snap = props.snap;
      const studio = props.studio;

      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState('');
      const [active, setActive] = useState(0);
      const [box, setBox] = useState(null);
      const wrapRef = useRef(null);
      const inputRef = useRef(null);
      const anchorRef = useRef(nextId('anchor'));

      const listId = 'fs-list-' + role;
      const ready = snap.themeReady === true;
      const fonts = snap.fonts.items;
      const currentFamily = snap.fontFamilies[role];
      const currentDisplay = displayFamily(currentFamily);
      const idleLabel = currentDisplay === '' ? t('family.default') : currentDisplay;

      const entries = useMemo(
        function () {
          return buildEntries(query, fonts, t);
        },
        [fonts, query, t]
      );

      useEffect(
        function () {
          if (!open) return undefined;
          if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined;
          function onOutside(event) {
            const root = wrapRef.current;
            if (root !== null && root !== undefined && typeof root.contains === 'function' && event.target !== null && root.contains(event.target)) return;
            setOpen(false);
            setQuery('');
          }
          document.addEventListener('mousedown', onOutside, true);
          return function () {
            document.removeEventListener('mousedown', onOutside, true);
          };
        },
        [open]
      );

      /**
       * Keep the popover inside the viewport: flip it above the field when the
       * space below is too small, and cap its height to the room that is left.
       * Re-measured on open, on any scroll/resize, and when the list changes.
       */
      useLayoutEffect(
        function () {
          if (!open) return undefined;
          if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;

          function place() {
            const node = inputRef.current;
            if (node === null || node === undefined || typeof node.getBoundingClientRect !== 'function') return;
            const rect = node.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return;
            const viewport = typeof window.innerHeight === 'number' && window.innerHeight > 0 ? window.innerHeight : 0;
            const viewportWidth = typeof window.innerWidth === 'number' && window.innerWidth > 0 ? window.innerWidth : 0;
            if (viewport === 0) return;
            const below = viewport - rect.bottom - POPOVER_GAP - POPOVER_VIEWPORT_PAD;
            const above = rect.top - POPOVER_GAP - POPOVER_VIEWPORT_PAD;
            const flip = below < POPOVER_MIN_HEIGHT && above > below;
            const room = Math.max(POPOVER_MIN_HEIGHT, Math.floor(flip ? above : below));
            const maxHeight = Math.min(POPOVER_MAX_HEIGHT, room);
            const width = viewportWidth > 0 ? Math.max(120, Math.min(rect.width, viewportWidth - POPOVER_VIEWPORT_PAD * 2)) : rect.width;
            const left = Math.max(POPOVER_VIEWPORT_PAD, Math.min(rect.left, viewportWidth - width - POPOVER_VIEWPORT_PAD));
            const next = {
              placement: flip ? 'top' : 'bottom',
              maxHeight: Math.round(maxHeight),
              width: Math.round(width),
              left: Math.round(left),
              top: flip ? null : Math.round(rect.bottom + POPOVER_GAP),
              bottom: flip ? Math.max(0, Math.round(viewport - rect.top + POPOVER_GAP)) : null,
            };
            setBox(function (previous) {
              if (
                previous !== null &&
                previous.placement === next.placement &&
                previous.maxHeight === next.maxHeight &&
                previous.width === next.width &&
                previous.left === next.left &&
                previous.top === next.top &&
                previous.bottom === next.bottom
              ) {
                return previous;
              }
              return next;
            });
          }

          place();
          if (typeof window.addEventListener === 'function') {
            window.addEventListener('resize', place);
            window.addEventListener('scroll', place, true);
          }
          return function () {
            if (typeof window.removeEventListener === 'function') {
              window.removeEventListener('resize', place);
              window.removeEventListener('scroll', place, true);
            }
          };
        },
        [open, query, entries.list.length]
      );

      /** Keyboard highlight must stay scrolled into view inside the popover. */
      useEffect(
        function () {
          if (!open || typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
          const node = document.getElementById('fs-opt-' + role + '-' + String(active));
          if (node !== null && node !== undefined && typeof node.scrollIntoView === 'function') {
            try {
              node.scrollIntoView({ block: 'nearest' });
            } catch (error) {
              /* ignore */
            }
          }
        },
        [open, active, query, role]
      );

      const commit = useCallback(
        function (value) {
          setOpen(false);
          setQuery('');
          setActive(0);
          studio.setFontFamily(role, value);
        },
        [role, studio]
      );

      function commitIndex(index) {
        const entry = entries.list[index];
        if (entry === undefined) return;
        commit(entry.value);
      }

      function onFocus(event) {
        setOpen(true);
        setQuery('');
        setActive(0);
        setBox(null);
        const node = event !== null && event !== undefined && event.target !== null && event.target !== undefined ? event.target : inputRef.current;
        if (node !== null && node !== undefined && typeof node.select === 'function') {
          try {
            node.select();
          } catch (error) {
            /* ignore */
          }
        }
      }

      /** Leaving the field without choosing anything is a cancel, never a write. */
      function onBlur() {
        setOpen(false);
        setQuery('');
        setActive(0);
      }

      /** After Escape the popover is closed but the input keeps focus; a click reopens it. */
      function onClick() {
        if (open || !ready) return;
        setOpen(true);
        setQuery('');
        setActive(0);
      }

      function onKeyDown(event) {
        const native = event.nativeEvent || {};
        if (native.isComposing === true || native.keyCode === 229) return;
        const key = event.key;
        const count = entries.list.length;
        if (key === 'ArrowDown') {
          event.preventDefault();
          setOpen(true);
          setActive(function (previous) {
            return count === 0 ? 0 : (previous + 1) % count;
          });
          return;
        }
        if (key === 'ArrowUp') {
          event.preventDefault();
          setOpen(true);
          setActive(function (previous) {
            return count === 0 ? 0 : (previous - 1 + count) % count;
          });
          return;
        }
        if (key === 'Home') {
          if (!open) return;
          event.preventDefault();
          setActive(0);
          return;
        }
        if (key === 'End') {
          if (!open) return;
          event.preventDefault();
          setActive(Math.max(0, count - 1));
          return;
        }
        if (key === 'Escape') {
          if (!open) return;
          event.preventDefault();
          setOpen(false);
          setQuery('');
          setActive(0);
          return;
        }
        if (key === 'Enter') {
          event.preventDefault();
          const entry = open ? entries.list[active] : undefined;
          if (entry !== undefined) {
            commit(entry.value);
            return;
          }
          const trimmed = query.trim();
          if (trimmed !== '') commit(trimmed);
          return;
        }
        if (key === 'Tab') {
          // Tab moves focus on. It cancels the search like blur does and never
          // commits a half-typed family name.
          if (open) {
            setOpen(false);
            setQuery('');
            setActive(0);
          }
          return;
        }
      }

      function onOptionMouseDown(event) {
        event.preventDefault();
      }

      const fontsStatus = snap.fonts.status;

      const popoverStyle =
        box === null
          ? { maxHeight: POPOVER_MAX_HEIGHT + 'px' }
          : {
              top: box.top === null ? undefined : box.top + 'px',
              bottom: box.bottom === null ? undefined : box.bottom + 'px',
              left: box.left + 'px',
              width: box.width + 'px',
              maxHeight: box.maxHeight + 'px',
            };

      const optionNodes = open
        ? entries.list.map(function (entry, index) {
            const isActive = index === active;
            const selected = entry.kind === 'font' ? displayFamily(currentFamily).toLowerCase() === entry.value.toLowerCase() : displayFamily(currentFamily) === '';
            return h(
              'button',
              {
                key: entry.kind + ':' + entry.value,
                id: 'fs-opt-' + role + '-' + String(index),
                type: 'button',
                role: 'option',
                'aria-selected': selected,
                'data-active': isActive ? 'true' : 'false',
                'data-selected': selected ? 'true' : 'false',
                className: 'fs-option' + (entry.kind === 'font' ? '' : ' fs-option-special'),
                style: entry.preview === '' ? undefined : { fontFamily: cssFontStack(entry.preview, RENDER_FALLBACK[role]) },
                onMouseDown: onOptionMouseDown,
                onMouseEnter: function () {
                  setActive(index);
                },
                onClick: function () {
                  commit(entry.value);
                },
              },
              h('span', { className: 'fs-option-label' }, entry.label),
              selected ? h('span', { className: 'fs-option-check', 'aria-hidden': true }, '✓') : null
            );
          })
        : null;

      const popover =
        open === true && typeof h === 'function'
          ? h(
              'div',
              {
                className: 'fs-popover',
                id: listId,
                role: 'listbox',
                'aria-label': t('role.' + role + '.family'),
                'data-placement': box === null ? 'bottom' : box.placement,
                style: popoverStyle,
              },
              fontsStatus === 'loading'
                ? h('div', { className: 'fs-popover-note' }, t('font.loading'))
                : null,
              fontsStatus === 'error'
                ? h(
                    'div',
                    { className: 'fs-popover-note fs-popover-note-error' },
                    h('span', null, t('font.error', { message: snap.fonts.error })),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fs-banner-action',
                        onMouseDown: onOptionMouseDown,
                        onClick: function () {
                          studio.loadFonts(true);
                        },
                      },
                      t('font.retry')
                    )
                  )
                : null,
              fontsStatus === 'ready' && fonts.length === 0
                ? h('div', { className: 'fs-popover-note' }, t('font.emptyList'))
                : null,
              fontsStatus === 'ready' && entries.total === 0 && query.trim() !== ''
                ? h('div', { className: 'fs-popover-note' }, t('family.empty'))
                : null,
              optionNodes,
              entries.total > MAX_VISIBLE_FONTS
                ? h(
                    'div',
                    { className: 'fs-popover-note' },
                    t('family.count', { count: entries.total, shown: MAX_VISIBLE_FONTS })
                  )
                : null
            )
          : null;

      const statusLine =
        fontsStatus === 'loading'
          ? h('div', { className: 'fs-field-status' }, t('font.loading'))
          : fontsStatus === 'error'
            ? h(
                'div',
                { className: 'fs-field-status fs-field-status-error' },
                h('span', null, t('font.error', { message: snap.fonts.error })),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fs-banner-action',
                    onClick: function () {
                      studio.loadFonts(true);
                    },
                  },
                  t('font.retry')
                )
              )
            : null;

      return h(
        'div',
        { className: 'fs-combo', ref: wrapRef, 'data-open': open ? 'true' : 'false' },
        h(
          'div',
          { className: 'fs-combo-field' },
          h('input', {
            ref: inputRef,
            id: anchorRef.current,
            type: 'text',
            role: 'combobox',
            className: 'fs-input',
            value: open ? query : idleLabel,
            placeholder: open ? t('family.search') : idleLabel,
            'aria-labelledby': 'fs-label-family-' + role,
            'aria-expanded': open,
            'aria-controls': listId,
            'aria-autocomplete': 'list',
            'aria-activedescendant': open && entries.list.length > 0 ? 'fs-opt-' + role + '-' + String(active) : undefined,
            autoComplete: 'off',
            spellCheck: false,
            maxLength: 200,
            disabled: !ready,
            title: t('role.' + role + '.family'),
            onFocus: onFocus,
            onBlur: onBlur,
            onClick: onClick,
            onKeyDown: onKeyDown,
            onChange: function (event) {
              const next = event.target.value;
              setQuery(next);
              setOpen(true);
              // Highlight the first real match (or the custom entry) so Enter
              // confirms what the user typed instead of the default entry.
              setActive(activeIndexForQuery(buildEntries(next, fonts, t).list, next));
            },
          }),
          h(
            'span',
            { className: 'fs-combo-chevron', 'aria-hidden': true },
            h(
              'svg',
              { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'none', focusable: false },
              h('path', { d: 'M2.5 4.5 6 8 9.5 4.5', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round' })
            )
          )
        ),
        popover,
        statusLine
      );
    }

    function SizeField(props) {
      const t = props.t;
      const role = props.role;
      const snap = props.snap;
      const studio = props.studio;
      const spec = SPECS[role];
      const value = snap.fontSizes[role];
      const ready = snap.themeReady === true;
      const roleTitle = t('role.' + role + '.title');
      const increaseLabel = t('role.increaseFor', { role: roleTitle });
      const decreaseLabel = t('role.decreaseFor', { role: roleTitle });
      return h(
        'div',
        { className: 'fs-size' },
        h(
          'button',
          {
            type: 'button',
            className: 'fs-size-btn',
            'aria-label': decreaseLabel,
            title: decreaseLabel,
            disabled: !ready || value <= spec.min,
            onClick: function () {
              studio.setFontSize(role, value - 1);
            },
          },
          h('span', { 'aria-hidden': true }, '\u2212')
        ),
        h(
          'span',
          {
            className: 'fs-size-value',
            role: 'spinbutton',
            'aria-label': t('role.' + role + '.size'),
            'aria-valuenow': value,
            'aria-valuemin': spec.min,
            'aria-valuemax': spec.max,
            'aria-valuetext': String(value) + ' ' + t('unit.px'),
            'aria-describedby': 'fs-range-' + role,
            'aria-live': 'polite',
          },
          String(value)
        ),
        h('span', { className: 'fs-size-unit' }, t('unit.px')),
        h(
          'button',
          {
            type: 'button',
            className: 'fs-size-btn',
            'aria-label': increaseLabel,
            title: increaseLabel,
            disabled: !ready || value >= spec.max,
            onClick: function () {
              studio.setFontSize(role, value + 1);
            },
          },
          h('span', { 'aria-hidden': true }, '+')
        )
      );
    }

    function RoleBlock(props) {
      const t = props.t;
      const role = props.role;
      const snap = props.snap;
      const studio = props.studio;
      const spec = SPECS[role];
      const ready = snap.themeReady === true;
      return h(
        'section',
        { className: 'fs-group', 'aria-label': t('role.' + role + '.title') },
        h(
          'div',
          { className: 'fs-group-head' },
          h(
            'div',
            { className: 'fs-group-titles' },
            h('div', { className: 'fs-group-title' }, t('role.' + role + '.title')),
            h('div', { className: 'fs-group-desc' }, t('role.' + role + '.description')),
            h(
              'div',
              { className: 'fs-group-meta', id: 'fs-range-' + role },
              t('role.range', { min: String(spec.min), max: String(spec.max), default: String(spec.default) })
            )
          ),
          h(
            'div',
            { className: 'fs-group-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'fs-btn',
                'aria-label': t('role.resetFor', { role: t('role.' + role + '.title') }),
                title: t('role.resetFor', { role: t('role.' + role + '.title') }),
                disabled: !ready,
                onClick: function () {
                  studio.resetRole(role);
                },
              },
              t('role.reset')
            )
          )
        ),
        h(
          'div',
          { className: 'fs-row' },
          h('div', { className: 'fs-row-label', id: 'fs-label-family-' + role }, t('role.family')),
          h('div', { className: 'fs-row-control' }, h(FamilyField, { t: t, role: role, snap: snap, studio: studio }))
        ),
        h(
          'div',
          { className: 'fs-row' },
          h('div', { className: 'fs-row-label', id: 'fs-label-size-' + role }, t('role.size')),
          h('div', { className: 'fs-row-control' }, h(SizeField, { t: t, role: role, snap: snap, studio: studio }))
        )
      );
    }

    function Switch(props) {
      const checked = props.checked === true;
      const disabled = props.disabled === true;
      const hint = typeof props.hint === 'string' ? props.hint : '';
      const labelId = props.id + '-label';
      return h(
        'div',
        { className: 'fs-switch-row' },
        h(
          'div',
          { className: 'fs-switch-text' },
          h('span', { className: 'fs-switch-label', id: labelId }, props.label),
          hint !== '' ? h('span', { className: 'fs-switch-hint' }, hint) : null
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'switch',
            id: props.id,
            className: 'fs-switch',
            'aria-checked': checked === true ? 'true' : 'false',
            'aria-labelledby': labelId,
            disabled: disabled,
            onClick: function () {
              if (disabled === true) return;
              if (typeof props.onChange === 'function') props.onChange(checked !== true);
            },
          },
          h('span', { className: 'fs-switch-thumb', 'aria-hidden': true })
        )
      );
    }

    function ColorSection(props) {
      const t = props.t;
      const snap = props.snap;
      const studio = props.studio;
      const colors = snap.colors;
      const official = snap.officialColors;
      const status = colors.status;
      const ready = status === 'ready';
      const monetOn = colors.textColorFromWallpaper === true;
      const separate = colors.themeDarkSeparate === true;
      const modes = separate === true ? ['light', 'dark'] : ['light'];
      let hasManual = false;
      for (let i = 0; i < COLOR_ROLES.length; i += 1) {
        if (colors.themeColors[COLOR_ROLES[i]] !== undefined) {
          hasManual = true;
          break;
        }
      }
      const monetBusy = colors.monetStatus === 'sampling';

      function shownColor(role, mode) {
        if (monetOn === true) {
          const derived = colors.derived[role];
          if (derived !== null && derived !== undefined) {
            const value = mode === 'dark' ? derived.dark : derived.light;
            if (typeof value === 'string' && value !== '') return value;
          }
          return official[mode][role];
        }
        const entry = colors.themeColors[role];
        if (entry !== undefined) {
          const value = mode === 'dark' ? entry.dark : entry.light;
          if (typeof value === 'string' && value !== '') return value;
        }
        return official[mode][role];
      }

      let monetStatusText = '';
      if (monetOn === true) {
        if (colors.monetStatus === 'sampling') monetStatusText = t('color.monet.sampling');
        else if (colors.monetStatus === 'ready') {
          monetStatusText = colors.monetTitle !== '' ? t('color.monet.ready', { title: colors.monetTitle }) : t('color.monet.readyUntitled');
        } else if (colors.monetStatus === 'unavailable') {
          const reason = colors.monetReason === 'no-selection' || colors.monetReason === 'not-in-inventory' || colors.monetReason === 'image-missing' ? colors.monetReason : 'unknown';
          monetStatusText = t('color.monet.unavailable', { reason: t('color.reason.' + reason) });
        } else if (colors.monetStatus === 'error') monetStatusText = t('color.monet.error');
      }
      const monetRetry = monetOn === true && (colors.monetStatus === 'error' || colors.monetStatus === 'unavailable');

      return h(
        'section',
        { className: 'fs-group fs-colors', 'aria-label': t('color.title') },
        h(
          'div',
          { className: 'fs-group-head' },
          h(
            'div',
            { className: 'fs-group-titles' },
            h('div', { className: 'fs-group-title' }, t('color.title')),
            h('div', { className: 'fs-group-desc' }, t('color.description'))
          ),
          h(
            'div',
            { className: 'fs-group-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'fs-btn',
                disabled: !ready || monetOn || !hasManual,
                title: t('color.resetHint'),
                onClick: function () {
                  studio.resetColors();
                },
              },
              t('color.reset')
            )
          )
        ),
        status === 'loading' ? h('div', { className: 'fs-color-status', role: 'status' }, t('color.loading')) : null,
        status === 'error'
          ? h(Banner, {
              t: t,
              tone: 'error',
              message: t('color.loadFailed', { message: colors.error === '' ? t('error.unknown') : colors.error }),
              actionLabel: t('color.retry'),
              onAction: function () {
                studio.loadState(true);
              },
            })
          : null,
        ready === false
          ? null
          : h(
              'div',
              { className: 'fs-colors-body' },
              h(Switch, {
                t: t,
                id: 'fs-switch-dark-separate',
                label: t('color.darkSeparate'),
                hint: t('color.darkSeparateHint'),
                checked: separate,
                onChange: function (next) {
                  studio.setThemeDarkSeparate(next);
                },
              }),
              h(Switch, {
                t: t,
                id: 'fs-switch-monet',
                label: t('color.monet'),
                hint: t('color.monetHint'),
                checked: monetOn,
                onChange: function (next) {
                  studio.setTextColorFromWallpaper(next);
                },
              }),
              h(
                'div',
                { className: 'fs-row' },
                h('label', { className: 'fs-row-label', htmlFor: 'fs-monet-variant' }, t('color.variant')),
                h(
                  'div',
                  { className: 'fs-row-control' },
                  h(
                    'select',
                    {
                      id: 'fs-monet-variant',
                      className: 'fs-select',
                      value: colors.monetVariant,
                      disabled: monetBusy === true,
                      onChange: function (event) {
                        studio.setMonetVariant(event.target.value);
                      },
                    },
                    MONET_VARIANTS.map(function (variant) {
                      return h('option', { key: variant, value: variant }, t('color.variant.' + variant));
                    })
                  )
                )
              ),
              monetStatusText !== ''
                ? h(
                    'div',
                    { className: 'fs-color-status', role: 'status' },
                    h('span', { className: 'fs-banner-text' }, monetStatusText),
                    monetRetry === true
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'fs-banner-action',
                            onClick: function () {
                              studio.refreshMonet();
                            },
                          },
                          t('color.monet.retry')
                        )
                      : null
                  )
                : null,
              monetOn === true ? h('div', { className: 'fs-color-locked' }, t('color.locked')) : null,
              h(
                'div',
                { className: 'fs-color-grid' },
                COLOR_ROLES.map(function (role) {
                  return h(
                    'div',
                    { className: 'fs-color-row', key: role },
                    h('div', { className: 'fs-color-role' }, t('color.role.' + role)),
                    h(
                      'div',
                      { className: 'fs-color-fields' },
                      modes.map(function (mode) {
                        const inputId = 'fs-color-' + role + '-' + mode;
                        return h(
                          'label',
                          { className: 'fs-color-field', key: mode, htmlFor: inputId },
                          h('span', { className: 'fs-color-mode' }, t('color.mode.' + mode)),
                          h('input', {
                            type: 'color',
                            className: 'fs-color-input',
                            id: inputId,
                            value: shownColor(role, mode),
                            disabled: monetOn,
                            'aria-label': t('color.picker', { role: t('color.role.' + role), mode: t('color.mode.' + mode) }),
                            onChange: function (event) {
                              studio.setColor(role, mode, event.target.value);
                            },
                          })
                        );
                      })
                    )
                  );
                })
              )
            )
      );
    }

    function FontStudioSection(sectionProps) {
      const props = sectionProps === null || sectionProps === undefined ? {} : sectionProps;
      const t =
        typeof props.t === 'function'
          ? props.t
          : function (key) {
              return key;
            };
      const studio = props.studio;
      const snap = useStudio(studio);
      const ready = snap.themeReady === true;

      return h(
        'div',
        { className: 'fs-panel' },
        h(
          'div',
          { className: 'fs-intro' },
          h('span', { className: 'fs-intro-mark' }, h(Mark, { size: 22 })),
          h(
            'div',
            { className: 'fs-intro-body' },
            h('div', { className: 'fs-intro-title' }, t('intro.title')),
            h('div', { className: 'fs-intro-description' }, t('intro.description'))
          ),
          h(
            'div',
            { className: 'fs-intro-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'fs-btn',
                disabled: !ready,
                title: t('intro.resetAllHint'),
                onClick: function () {
                  studio.resetAll();
                },
              },
              t('intro.resetAll')
            )
          )
        ),
        ready === false
          ? h(Banner, {
              t: t,
              message: snap.themeStatus === 'timeout' ? t('theme.unavailable') : t('theme.pending'),
            })
          : null,
        h(PreviewCard, { t: t, snap: snap }),
        ROLES.map(function (role) {
          return h(RoleBlock, { key: role, t: t, role: role, snap: snap, studio: studio });
        }),
        h(ColorSection, { t: t, snap: snap, studio: studio }),
        h(
          'div',
          { className: 'fs-footer' },
          h('div', { className: 'fs-footer-line' }, t('footer.storage')),
          h('div', { className: 'fs-footer-line' }, t('footer.source')),
          h('div', { className: 'fs-footer-line' }, t('footer.colors'))
        ),
        snap.notice !== ''
          ? h(
              'div',
              { className: 'fs-toast', role: 'status', 'aria-live': 'polite' },
              h('span', { className: 'fs-banner-text' }, snap.notice),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fs-banner-close',
                  'aria-label': t('notice.dismiss'),
                  title: t('notice.dismiss'),
                  onClick: function () {
                    studio.clearNotice();
                  },
                },
                '×'
              )
            )
          : null
      );
    }

    // ------------------------------------------------------------------ css

    const CSS = [
      '.fs-panel{display:flex;flex-direction:column;gap:0;min-width:0;color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px}',
      '.fs-intro{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;padding:2px 0 16px}',
      '.fs-intro-mark{display:inline-flex;align-items:center;justify-content:center;flex:none;width:30px;height:30px;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.fs-intro-body{display:flex;flex-direction:column;gap:2px;flex:1 1 240px;min-width:0}',
      '.fs-intro-title{font-size:15px;line-height:22px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.fs-intro-description{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-intro-actions{display:flex;align-items:center;gap:8px;flex:none}',
      '.fs-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:6px;height:30px;padding:0 12px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;line-height:18px;cursor:pointer;transition:background 150ms ease,border-color 150ms ease}',
      '.fs-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.fs-btn:disabled{opacity:.45;cursor:not-allowed}',
      '.fs-banner{display:flex;align-items:flex-start;gap:8px;margin:0 0 12px;padding:8px 10px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.fs-banner-error{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-label-primary)}',
      '.fs-banner-text{flex:1 1 auto;min-width:0;overflow-wrap:anywhere}',
      '.fs-banner-action,.fs-banner-close{flex:none;border:none;background:none;padding:0;font:inherit;font-size:12px;line-height:18px;color:var(--dsw-alias-brand-primary);cursor:pointer}',
      '.fs-banner-close{font-size:14px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-banner-action:hover,.fs-banner-close:hover{text-decoration:underline}',
      '.fs-toast{position:sticky;bottom:12px;z-index:30;display:flex;align-items:flex-start;gap:8px;align-self:center;max-width:min(100%,560px);margin:8px 0 0;padding:8px 10px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:0 8px 24px color-mix(in srgb,#000 20%,transparent);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}',
      '.fs-preview{display:flex;flex-direction:column;gap:12px;padding:12px 14px;margin:0 0 4px;border-radius:var(--dsw-radius-lg);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}',
      '.fs-preview-head{display:flex;flex-direction:column;gap:2px}',
      '.fs-preview-title{font-size:13px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.fs-preview-caption{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-preview-list{display:flex;flex-direction:column;gap:10px}',
      '.fs-preview-item{display:flex;flex-direction:column;gap:4px;min-width:0}',
      '.fs-preview-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-preview-role{color:var(--dsw-alias-label-secondary)}',
      '.fs-preview-family{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%}',
      '.fs-preview-size{font-variant-numeric:tabular-nums}',
      '.fs-preview-dot{opacity:.6}',
      '.fs-preview-sample{color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.5}',
      '.fs-preview-sample-code,.fs-preview-sample-terminal{border-radius:var(--dsw-radius-sm,4px);padding:6px 8px;background:var(--dsw-alias-bg-layer-2)}',
      '.fs-group{display:flex;flex-direction:column;gap:12px;padding:16px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}',
      '.fs-group-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap}',
      '.fs-group-titles{display:flex;flex-direction:column;gap:2px;flex:1 1 240px;min-width:0}',
      '.fs-group-title{font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}',
      '.fs-group-desc{font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}',
      '.fs-group-meta{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.fs-group-actions{display:flex;align-items:center;gap:8px;flex:none}',
      '.fs-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}',
      '.fs-row-label{flex:none;width:64px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.fs-row-control{flex:1 1 240px;min-width:0;display:flex;align-items:center;gap:8px}',
      '.fs-combo{position:relative;flex:1 1 auto;min-width:0}',
      '.fs-combo-field{position:relative;display:flex;align-items:center}',
      '.fs-input{box-sizing:border-box;width:100%;height:36px;padding:0 32px 0 12px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:14px;line-height:22px;font-family:inherit;outline:none}',
      '.fs-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.fs-input:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,var(--dsw-alias-border-l2))}',
      '.fs-input:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,transparent)}',
      '.fs-input:disabled{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-tertiary);cursor:not-allowed}',
      '.fs-combo-chevron{position:absolute;right:11px;display:inline-flex;align-items:center;justify-content:center;pointer-events:none;color:var(--dsw-alias-label-tertiary);transition:transform 150ms ease}',
      '.fs-combo[data-open="true"] .fs-combo-chevron{transform:rotate(180deg)}',
      '.fs-popover{position:fixed;z-index:60;display:flex;flex-direction:column;gap:2px;max-height:280px;overflow-y:auto;overscroll-behavior:contain;padding:4px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1);box-shadow:0 10px 28px color-mix(in srgb,#000 22%,transparent)}',
      '.fs-option{display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:4px 8px;border:none;border-radius:var(--dsw-radius-sm,4px);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left;cursor:pointer}',
      '.fs-option[data-active="true"]{background:var(--dsw-alias-interactive-bg-hover)}',
      '.fs-option[data-selected="true"]{color:var(--dsw-alias-brand-primary)}',
      '.fs-option-special{color:var(--dsw-alias-label-secondary)}',
      '.fs-option-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.fs-option-check{flex:none;color:var(--dsw-alias-brand-primary)}',
      '.fs-popover-note{display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 8px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-popover-note-error{color:var(--dsw-alias-label-primary)}',
      '.fs-field-status{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-field-status-error{color:var(--dsw-alias-label-secondary)}',
      '.fs-size{display:inline-flex;align-items:center;gap:6px}',
      '.fs-size-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:15px;line-height:1;cursor:pointer;transition:background 150ms ease}',
      '.fs-size-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.fs-size-btn:disabled{opacity:.4;cursor:not-allowed}',
      '.fs-size-value{min-width:28px;text-align:right;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.fs-size-unit{font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.fs-colors-body{display:flex;flex-direction:column;gap:12px}',
      '.fs-switch-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:space-between}',
      '.fs-switch-text{display:flex;flex-direction:column;gap:2px;flex:1 1 240px;min-width:0}',
      '.fs-switch-label{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}',
      '.fs-switch-hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-switch{position:relative;flex:none;width:36px;height:20px;padding:0;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);cursor:pointer;transition:background 150ms ease,border-color 150ms ease}',
      '.fs-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}',
      '.fs-switch:disabled{opacity:.45;cursor:not-allowed}',
      '.fs-switch-thumb{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:999px;background:var(--dsw-alias-label-primary);transition:transform 150ms ease}',
      '.fs-switch[aria-checked="true"] .fs-switch-thumb{transform:translateX(16px);background:var(--dsw-alias-bg-layer-1)}',
      '.fs-select{box-sizing:border-box;height:32px;min-width:160px;padding:0 10px;border-radius:var(--dsw-radius-md);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}',
      '.fs-select:disabled{opacity:.55;cursor:not-allowed}',
      '.fs-color-status{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-color-locked{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-color-grid{display:flex;flex-direction:column;gap:8px}',
      '.fs-color-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap}',
      '.fs-color-role{flex:none;width:64px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.fs-color-fields{display:flex;align-items:center;gap:12px;flex-wrap:wrap;flex:1 1 240px;min-width:0}',
      '.fs-color-field{display:inline-flex;align-items:center;gap:6px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-color-input{box-sizing:border-box;width:36px;height:26px;padding:0;border-radius:var(--dsw-radius-sm,4px);border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);cursor:pointer}',
      '.fs-color-input:disabled{opacity:.5;cursor:not-allowed}',
      '.fs-color-input::-webkit-color-swatch-wrapper{padding:2px}',
      '.fs-color-input::-webkit-color-swatch{border:none;border-radius:2px}',
      '.fs-footer{display:flex;flex-direction:column;gap:4px;padding-top:12px;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}',
      '.fs-panel button:focus-visible,.fs-panel input:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}',
      '.fs-panel button{font-family:inherit}',
      '@media (max-width:640px){.fs-row-label{width:auto;flex:0 0 auto;font-size:12px}.fs-row-control{flex-basis:100%}.fs-intro-actions{flex:1 1 100%;justify-content:flex-start}}',
      '@media (prefers-reduced-motion:reduce){.fs-btn,.fs-size-btn,.fs-combo-chevron{transition:none}}',
    ].join('\n');

    function injectStyles(ctx) {
      ctx.effect(
        function () {
          if (typeof document === 'undefined' || document === null || document.head === undefined || document.head === null) {
            return function () {};
          }
          const style = document.createElement('style');
          style.setAttribute('data-dsh-plugin', 'font-studio');
          style.textContent = CSS;
          document.head.appendChild(style);
          return function () {
            try {
              if (typeof style.remove === 'function') style.remove();
              else if (style.parentNode !== null && style.parentNode !== undefined) style.parentNode.removeChild(style);
            } catch (error) {
              /* ignore */
            }
          };
        },
        'font-studio: styles'
      );
    }

    // ------------------------------------------------------------------ entry

    function apply(ctx) {
      try {
        ctx.effect(
          function () {
            return ctx.locale.register(NS, { zh: ZH, en: EN });
          },
          'font-studio: locale copy'
        );

        const t = ctx.locale.bind(NS);
        injectStyles(ctx);

        const studio = createStudio(ctx, t);
        ctx.effect(
          function () {
            return function () {
              studio.dispose();
            };
          },
          'font-studio: studio lifetime'
        );

        function registerSection() {
          const disposers = [];
          disposers.push(
            ctx.slots.register(
              {
                name: 'settings.section',
                id: SECTION_ID,
                order: 510,
                label: function () {
                  return t('nav.label');
                },
                locale: NS,
                // The renderer CALLS inject() to build the props business face.
                inject: function () {
                  return { t: t, studio: studio };
                },
              },
              FontStudioSection
            )
          );
          try {
            const iconInject = ctx.slots.inject('settings.section.icon', function () {
              const disposer = ctx.slots.register(
                {
                  name: 'settings.section.icon',
                  id: SECTION_ID,
                  locale: NS,
                },
                SectionIcon
              );
              disposers.push(disposer);
              return disposer;
            });
            if (typeof iconInject === 'function') disposers.push(iconInject);
          } catch (error) {
            console.error('[font-studio] settings.section.icon is not available', error);
          }
          return function () {
            for (let i = 0; i < disposers.length; i += 1) {
              try {
                disposers[i]();
              } catch (error) {
                /* ignore */
              }
            }
          };
        }

        ctx.effect(
          function () {
            return ctx.slots.inject('settings.section', registerSection);
          },
          'font-studio: settings section'
        );
      } catch (error) {
        console.error('[font-studio] apply failed', error);
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply: apply,
    };
  },
});
