import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import CrazyGLWrapper, { useContent, useHeroAnimationFrame, useHeroReady, } from '@crazygl/core';
import metadata from './metadata.json';
import './style.css';
/* ─────────────────────────────────────────────────────────────────────────
   Neon Fluid — GPU 2D Eulerian fluid simulation (Stam 1999).

   Physics statement
     A real semi-Lagrangian fluid solver running entirely on the GPU. Each
     frame we step:
       1. Advect the velocity field along itself.
       2. Inject momentum + dye at the pointer (Gaussian splat).
       3. Compute divergence of the velocity field.
       4. Solve ∇²p = ∇·u with N Jacobi iterations.
       5. Subtract ∇p from velocity → divergence-free flow.
       6. Advect the dye field along the corrected velocity.
       7. Composite with a simple radial bloom + additive screen pass.

     This is exactly the canonical "Stable Fluids" pipeline (Stam, SIGGRAPH
     1999). The dye is RGB so different pointer paths smear different
     colours into the same fluid, and they blend like real ink.

   References
     - Stam, "Stable Fluids" (SIGGRAPH 1999).
     - GPU Gems 1, Ch. 38 ("Fast Fluid Dynamics Simulation on the GPU",
       Harris 2004) — the canonical GPU port of Stam's solver.
     - PavelDoGreat/WebGL-Fluid-Simulation (shader structure reference).

   Encoding
     We use RGBA8 ping-pong textures (universal headless support — float
     framebuffers fail on SwiftShader). Velocity is encoded with a bias:
       stored_rg = velocity * 0.5 + 0.5    (so [-1,1] → [0,1])
     A scale uniform (u_velScale) maps stored values back to simulation
     units on read. The dye channel is just [0,1] RGB directly.

   Coordinate spaces
     simUV     — normalized [0..1] in sim-grid space (always 1:1 aspect,
                 forced to a square sim domain regardless of canvas).
     fragCoord — pixel coords [0..res.x] × [0..res.y].
     screenUV  — [0..1] across the canvas (uses canvas aspect).
     u_input   — runtime pointer in 0..1 with top-left origin; Y FLIPPED
                 relative to WebGL's bottom-left FBO orientation.
   ───────────────────────────────────────────────────────────────────────── */
// Sim grid resolution. 192 is a strong balance — sharp dye smears, fast
// enough on integrated GPUs, and survives SwiftShader at headless capture.
const SIM_RES = 192;
// Jacobi pressure iterations — 20 gives clean divergence-free flow.
const PRESSURE_ITERS = 20;
const VERT = `#version 300 es
in vec2 a_position;
out vec2 v_uv;
void main() {
	v_uv = a_position * 0.5 + 0.5;
	gl_Position = vec4(a_position, 0.0, 1.0);
}`;
// Shared header — coordinate spaces + encoding helpers.
const FRAG_HEADER = `#version 300 es
precision highp float;
// Coordinate spaces:
//   v_uv      — [0..1] in sim-grid space (origin bottom-left, FBO convention)
//   u_texel   — 1.0 / simRes — single grid cell in UV units
//   stored_rg = velocity * 0.5 + 0.5  (decode: (rg - 0.5) * u_velScale)
in vec2 v_uv;
out vec4 outColor;
uniform vec2 u_texel;
uniform float u_velScale;
vec2 decodeVel(vec4 c) { return (c.rg - 0.5) * u_velScale; }
vec4 encodeVel(vec2 v) { return vec4(clamp(v / u_velScale + 0.5, 0.0, 1.0), 0.0, 1.0); }
`;
// Semi-Lagrangian advection — back-trace the position by dt*velocity and
// bilinearly sample the source field there. LINEAR filtering on the
// source texture does the bilinear sample for us automatically.
const FRAG_ADVECT = FRAG_HEADER + `
uniform sampler2D u_source;
uniform sampler2D u_velocity;
uniform float u_dt;
uniform float u_dissipation;
uniform float u_isVelocity;   // 1.0 if u_source is velocity-encoded, else 0.0

void main() {
	vec2 vel = decodeVel(texture(u_velocity, v_uv));
	// Back-trace in UV space (texel = 1/simRes; vel is in cells/sec, so
	// dt*vel*texel gives a UV offset).
	vec2 coord = v_uv - u_dt * vel * u_texel;
	if (u_isVelocity > 0.5) {
		vec2 v2 = decodeVel(texture(u_source, coord)) * u_dissipation;
		outColor = encodeVel(v2);
	} else {
		vec4 dye = texture(u_source, coord) * u_dissipation;
		outColor = vec4(dye.rgb, 1.0);
	}
}`;
// Splat — add a Gaussian blob of (colour | velocity) at u_point.
const FRAG_SPLAT = FRAG_HEADER + `
uniform sampler2D u_source;
uniform vec2 u_point;        // sim-uv [0..1]
uniform vec3 u_value;        // colour, or (vx, vy, 0)
uniform float u_radius;      // in sim-uv
uniform float u_isVelocity;
uniform float u_aspect;      // canvas aspect — used to keep the splat circular on-screen

void main() {
	// Make the splat circular in SCREEN space. The sim grid is square but
	// it stretches to fill the canvas at display time; without the aspect
	// correction, a circular grid splat would render as an ellipse.
	vec2 p = v_uv - u_point;
	p.x *= u_aspect;
	float falloff = exp(-dot(p, p) / max(u_radius * u_radius, 1e-6));

	if (u_isVelocity > 0.5) {
		vec2 oldV = decodeVel(texture(u_source, v_uv));
		vec2 addV = u_value.xy * falloff;
		outColor = encodeVel(oldV + addV);
	} else {
		vec4 oldC = texture(u_source, v_uv);
		vec3 addC = u_value.rgb * falloff;
		// Saturate-friendly add — never let dye exceed 1.0 cleanly.
		outColor = vec4(min(oldC.rgb + addC, vec3(1.0)), 1.0);
	}
}`;
// Divergence of the velocity field at this cell, central differences.
const FRAG_DIVERGENCE = FRAG_HEADER + `
uniform sampler2D u_velocity;
void main() {
	float L = decodeVel(texture(u_velocity, v_uv - vec2(u_texel.x, 0.0))).x;
	float R = decodeVel(texture(u_velocity, v_uv + vec2(u_texel.x, 0.0))).x;
	float B = decodeVel(texture(u_velocity, v_uv - vec2(0.0, u_texel.y))).y;
	float T = decodeVel(texture(u_velocity, v_uv + vec2(0.0, u_texel.y))).y;
	float div = 0.5 * (R - L + T - B);
	// Pack signed divergence into [0..1].
	outColor = vec4(clamp(div * 0.5 + 0.5, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;
// One Jacobi pressure iteration: p_new = (pL + pR + pB + pT - div) * 0.25
const FRAG_JACOBI = FRAG_HEADER + `
uniform sampler2D u_pressure;
uniform sampler2D u_divergence;
void main() {
	float L = (texture(u_pressure, v_uv - vec2(u_texel.x, 0.0)).r - 0.5) * 2.0;
	float R = (texture(u_pressure, v_uv + vec2(u_texel.x, 0.0)).r - 0.5) * 2.0;
	float B = (texture(u_pressure, v_uv - vec2(0.0, u_texel.y)).r - 0.5) * 2.0;
	float T = (texture(u_pressure, v_uv + vec2(0.0, u_texel.y)).r - 0.5) * 2.0;
	float div = (texture(u_divergence, v_uv).r - 0.5) * 2.0;
	float p = (L + R + B + T - div) * 0.25;
	outColor = vec4(clamp(p * 0.5 + 0.5, 0.0, 1.0), 0.0, 0.0, 1.0);
}`;
// Subtract ∇pressure from velocity → divergence-free flow.
const FRAG_GRADSUB = FRAG_HEADER + `
uniform sampler2D u_pressure;
uniform sampler2D u_velocity;
void main() {
	float L = (texture(u_pressure, v_uv - vec2(u_texel.x, 0.0)).r - 0.5) * 2.0;
	float R = (texture(u_pressure, v_uv + vec2(u_texel.x, 0.0)).r - 0.5) * 2.0;
	float B = (texture(u_pressure, v_uv - vec2(0.0, u_texel.y)).r - 0.5) * 2.0;
	float T = (texture(u_pressure, v_uv + vec2(0.0, u_texel.y)).r - 0.5) * 2.0;
	vec2 v = decodeVel(texture(u_velocity, v_uv));
	v -= 0.5 * vec2(R - L, T - B);
	outColor = encodeVel(v);
}`;
// Clear (used to wipe pressure between frames before re-solving).
const FRAG_CLEAR = FRAG_HEADER + `
uniform sampler2D u_source;
uniform float u_value;
void main() {
	outColor = texture(u_source, v_uv) * u_value;
}`;
// Display — sample dye, add a simple radial bloom (sample neighbours and
// take the max with falloff), apply tonemap + vignette + grain.
const FRAG_DISPLAY = `#version 300 es
precision highp float;
// Coordinate spaces:
//   v_uv      — [0..1] in CANVAS space (display pass uses canvas aspect)
in vec2 v_uv;
out vec4 outColor;
uniform sampler2D u_dye;
uniform vec3 u_bgColor;
uniform float u_glow;
uniform float u_exposure;
uniform float u_time;
uniform vec2 u_resolution;

void main() {
	vec4 base = texture(u_dye, v_uv);

	// Cheap bloom — 9-tap multi-radius max, weighted, additive on top of
	// the sharp sample. Acts like a glow without a multi-pass blur.
	vec3 glow = vec3(0.0);
	float texelX = 1.0 / u_resolution.x;
	float texelY = 1.0 / u_resolution.y;
	for (int i = 0; i < 9; i++) {
		float a = float(i) * 0.6981317; // 2π / 9
		float r1 = 4.0;
		float r2 = 12.0;
		vec2 o1 = vec2(cos(a) * r1 * texelX, sin(a) * r1 * texelY);
		vec2 o2 = vec2(cos(a) * r2 * texelX, sin(a) * r2 * texelY);
		glow += texture(u_dye, v_uv + o1).rgb * 0.6;
		glow += texture(u_dye, v_uv + o2).rgb * 0.3;
	}
	glow /= 9.0;

	vec3 col = base.rgb + glow * u_glow;

	// Tonemap (Reinhard-ish) so over-saturated overlaps don't clip flat.
	col *= u_exposure;
	col = col / (1.0 + col);

	// Composite over background.
	col = u_bgColor + col;

	// Vignette.
	vec2 p = v_uv - 0.5;
	col *= 1.0 - smoothstep(0.45, 1.0, length(p) * 1.25) * 0.55;

	// Filmic grain — multi-step non-linear hash. Never fract(sin); see
	// skill anti-patterns (moire on amplification).
	float seed = fract(u_time * 71.41);
	vec2 q = fract((gl_FragCoord.xy + vec2(seed * 7919.0, seed * 1283.0))
	                * vec2(123.34, 456.21));
	q += dot(q, q + 45.32);
	float g = fract(q.x * q.y);
	col += (g - 0.5) * 0.018;

	outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;
function parseHex(hex) {
    const h = hex.replace('#', '');
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
    const n = parseInt(full, 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
function compile(gl, type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        const err = gl.getShaderInfoLog(s);
        console.error('[neon-fluid] compile failed:', err);
        gl.deleteShader(s);
        throw new Error(err || 'compile failed');
    }
    return s;
}
function link(gl, vs, fs) {
    const p = gl.createProgram();
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
        console.error('[neon-fluid] link failed:', gl.getProgramInfoLog(p));
        throw new Error('link failed');
    }
    return p;
}
function createTexFBO(gl, w, h) {
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    // RGBA8 — universal. Even when EXT_color_buffer_float is available
    // SwiftShader headless capture flakes on float FBOs.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    return { tex, fbo, w, h };
}
function clearFBO(gl, fbo, r = 0.5, g = 0.5, b = 0, a = 1) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo.fbo);
    gl.viewport(0, 0, fbo.w, fbo.h);
    gl.clearColor(r, g, b, a);
    gl.clear(gl.COLOR_BUFFER_BIT);
}
function NeonFluidHero(props) {
    const { size, input, reducedMotion, backgroundColor = '#04030a', colorA = '#ff2d8a', colorB = '#5cf2ff', colorC = '#a26cff', dyeDissipation = 0.985, velocityDissipation = 0.992, flowSpeed = 1, glow = 1, exposure = 1.6, splatRadius = 0.12, splatForce = 1, ambientStir = 1, } = props;
    const content = useContent(props);
    useHeroReady(props);
    const canvasRef = React.useRef(null);
    const glRef = React.useRef(null);
    // All GL resources live in one ref so a single useEffect can build/destroy.
    const resRef = React.useRef(null);
    // Track previous pointer in sim-uv for momentum injection.
    const lastInputRef = React.useRef({ x: 0.5, y: 0.5, active: false });
    // Ambient stir state — wandering "phantom finger" that keeps the field
    // alive when no pointer activity has happened. Two slow drifting points.
    const stirRef = React.useRef({
        t: 0,
        a: { x: 0.35, y: 0.55, hue: 0 },
        b: { x: 0.70, y: 0.45, hue: 0.4 },
        c: { x: 0.50, y: 0.40, hue: 0.7 },
    });
    // Build all programs + buffers + ping-pong textures.
    React.useEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas)
            return;
        const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, premultipliedAlpha: false });
        if (!gl) {
            console.error('[neon-fluid] WebGL2 not available');
            return;
        }
        glRef.current = gl;
        try {
            const vs = compile(gl, gl.VERTEX_SHADER, VERT);
            const programs = {
                advect: link(gl, vs, compile(gl, gl.FRAGMENT_SHADER, FRAG_ADVECT)),
                splat: link(gl, vs, compile(gl, gl.FRAGMENT_SHADER, FRAG_SPLAT)),
                divergence: link(gl, vs, compile(gl, gl.FRAGMENT_SHADER, FRAG_DIVERGENCE)),
                jacobi: link(gl, vs, compile(gl, gl.FRAGMENT_SHADER, FRAG_JACOBI)),
                gradsub: link(gl, vs, compile(gl, gl.FRAGMENT_SHADER, FRAG_GRADSUB)),
                clear: link(gl, vs, compile(gl, gl.FRAGMENT_SHADER, FRAG_CLEAR)),
                display: link(gl, vs, compile(gl, gl.FRAGMENT_SHADER, FRAG_DISPLAY)),
            };
            // Cache uniform locations once.
            const uniformsByProgram = {};
            const uniformNames = {
                advect: ['u_texel', 'u_velScale', 'u_source', 'u_velocity', 'u_dt', 'u_dissipation', 'u_isVelocity'],
                splat: ['u_texel', 'u_velScale', 'u_source', 'u_point', 'u_value', 'u_radius', 'u_isVelocity', 'u_aspect'],
                divergence: ['u_texel', 'u_velScale', 'u_velocity'],
                jacobi: ['u_texel', 'u_velScale', 'u_pressure', 'u_divergence'],
                gradsub: ['u_texel', 'u_velScale', 'u_pressure', 'u_velocity'],
                clear: ['u_texel', 'u_velScale', 'u_source', 'u_value'],
                display: ['u_dye', 'u_bgColor', 'u_glow', 'u_exposure', 'u_time', 'u_resolution'],
            };
            for (const [k, p] of Object.entries(programs)) {
                const m = {};
                for (const n of uniformNames[k])
                    m[n] = gl.getUniformLocation(p, n);
                uniformsByProgram[k] = m;
            }
            // Fullscreen triangle.
            const quadBuf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
            // Same attribute name across all programs ('a_position'), but locations
            // can differ per program — bind per program just before drawing.
            const velocity = [
                createTexFBO(gl, SIM_RES, SIM_RES),
                createTexFBO(gl, SIM_RES, SIM_RES),
            ];
            const dye = [
                createTexFBO(gl, SIM_RES, SIM_RES),
                createTexFBO(gl, SIM_RES, SIM_RES),
            ];
            const pressure = [
                createTexFBO(gl, SIM_RES, SIM_RES),
                createTexFBO(gl, SIM_RES, SIM_RES),
            ];
            const divergence = createTexFBO(gl, SIM_RES, SIM_RES);
            // Initialise — velocity 0 (encoded = 0.5), dye 0, pressure 0.
            for (const v of velocity)
                clearFBO(gl, v, 0.5, 0.5, 0, 1);
            for (const d of dye)
                clearFBO(gl, d, 0, 0, 0, 1);
            for (const p of pressure)
                clearFBO(gl, p, 0.5, 0, 0, 1);
            clearFBO(gl, divergence, 0.5, 0, 0, 1);
            resRef.current = {
                programs,
                uniforms: uniformsByProgram,
                velocity,
                dye,
                pressure,
                divergence,
                velRead: 0,
                dyeRead: 0,
                pressRead: 0,
                quadBuf,
            };
        }
        catch {
            /* fall through — error already logged */
        }
        return () => {
            const r = resRef.current;
            if (!r)
                return;
            for (const k of Object.keys(r.programs))
                gl.deleteProgram(r.programs[k]);
            for (const t of [...r.velocity, ...r.dye, ...r.pressure, r.divergence]) {
                gl.deleteFramebuffer(t.fbo);
                gl.deleteTexture(t.tex);
            }
            if (r.quadBuf)
                gl.deleteBuffer(r.quadBuf);
            resRef.current = null;
        };
    }, []);
    // Match canvas pixel size to css size × dpr.
    React.useEffect(() => {
        const canvas = canvasRef.current;
        const gl = glRef.current;
        if (!canvas || !gl)
            return;
        const dpr = Math.min(size.dpr, 2);
        const w = Math.max(1, Math.floor(size.width * dpr));
        const h = Math.max(1, Math.floor(size.height * dpr));
        if (canvas.width !== w)
            canvas.width = w;
        if (canvas.height !== h)
            canvas.height = h;
    }, [size.width, size.height, size.dpr]);
    const bgVec = React.useMemo(() => parseHex(backgroundColor), [backgroundColor]);
    const palette = React.useMemo(() => [parseHex(colorA), parseHex(colorB), parseHex(colorC)], [colorA, colorB, colorC]);
    useHeroAnimationFrame(props.rootRef, ({ delta, elapsed }) => {
        const gl = glRef.current;
        const r = resRef.current;
        const canvas = canvasRef.current;
        if (!gl || !r || !canvas)
            return;
        // Clamp dt — large frame hiccups would back-trace far outside the
        // grid and the field would jump.
        const dt = Math.min(0.033, Math.max(0.001, delta)) * (reducedMotion ? 0 : 1);
        // Velocity scale — peak velocities encoded as ±VEL_SCALE map to [0..1].
        // At 192 grid, a "fast cursor" injects ~50 cells/sec — VEL_SCALE = 60
        // gives plenty of headroom without quantising small motions to 0.
        const VEL_SCALE = 60;
        const texelUV = 1 / SIM_RES;
        const aspect = canvas.width / Math.max(1, canvas.height);
        // Quad geometry attribute binding helper.
        const bindQuad = (program) => {
            const loc = gl.getAttribLocation(program, 'a_position');
            gl.bindBuffer(gl.ARRAY_BUFFER, r.quadBuf);
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
        };
        // Helper to run a single sim pass into a target FBO.
        const runPass = (programKey, target, setUniforms) => {
            const program = r.programs[programKey];
            gl.useProgram(program);
            bindQuad(program);
            const u = r.uniforms[programKey];
            if (u.u_texel)
                gl.uniform2f(u.u_texel, texelUV, texelUV);
            if (u.u_velScale)
                gl.uniform1f(u.u_velScale, VEL_SCALE);
            setUniforms();
            if (target) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
                gl.viewport(0, 0, target.w, target.h);
            }
            else {
                gl.bindFramebuffer(gl.FRAMEBUFFER, null);
                gl.viewport(0, 0, canvas.width, canvas.height);
            }
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        };
        // Bind a texture to a unit and uniform.
        const bindTex = (u, unit, tex) => {
            gl.activeTexture(gl.TEXTURE0 + unit);
            gl.bindTexture(gl.TEXTURE_2D, tex);
            if (u)
                gl.uniform1i(u, unit);
        };
        // ── 1. Advect velocity along itself ──
        {
            const src = r.velocity[r.velRead];
            const dst = r.velocity[1 - r.velRead];
            runPass('advect', dst, () => {
                const u = r.uniforms.advect;
                bindTex(u.u_source, 0, src.tex);
                bindTex(u.u_velocity, 1, src.tex);
                gl.uniform1f(u.u_dt, dt * flowSpeed * 60);
                gl.uniform1f(u.u_dissipation, velocityDissipation);
                gl.uniform1f(u.u_isVelocity, 1);
            });
            r.velRead = 1 - r.velRead;
        }
        // ── 2. Splats — momentum + dye at pointer movement, and ambient stir ──
        const dropSplat = (xUV, yUV, dvxSim, dvySim, col, radius) => {
            // Velocity splat into current velocity.
            {
                const src = r.velocity[r.velRead];
                const dst = r.velocity[1 - r.velRead];
                runPass('splat', dst, () => {
                    const u = r.uniforms.splat;
                    bindTex(u.u_source, 0, src.tex);
                    gl.uniform2f(u.u_point, xUV, yUV);
                    gl.uniform3f(u.u_value, dvxSim, dvySim, 0);
                    gl.uniform1f(u.u_radius, radius);
                    gl.uniform1f(u.u_isVelocity, 1);
                    gl.uniform1f(u.u_aspect, aspect);
                });
                r.velRead = 1 - r.velRead;
            }
            // Dye splat into current dye.
            {
                const src = r.dye[r.dyeRead];
                const dst = r.dye[1 - r.dyeRead];
                runPass('splat', dst, () => {
                    const u = r.uniforms.splat;
                    bindTex(u.u_source, 0, src.tex);
                    gl.uniform2f(u.u_point, xUV, yUV);
                    gl.uniform3f(u.u_value, col[0], col[1], col[2]);
                    gl.uniform1f(u.u_radius, radius);
                    gl.uniform1f(u.u_isVelocity, 0);
                    gl.uniform1f(u.u_aspect, aspect);
                });
                r.dyeRead = 1 - r.dyeRead;
            }
        };
        // Pointer-driven splat.
        // input is top-left origin; FBO uv has bottom-left origin. Flip Y.
        const ix = input.x;
        const iy = 1 - input.y;
        const last = lastInputRef.current;
        if (input.active && last.active && !reducedMotion) {
            const dx = (ix - last.x);
            const dy = (iy - last.y);
            const speed2 = dx * dx + dy * dy;
            if (speed2 > 1e-8) {
                // Convert pointer delta into sim cells/sec, then scale by force.
                // Multiplying by SIM_RES converts UV/frame into cells/frame; we
                // divide by dt to get cells/sec. ~6 is the empirical strength
                // that makes "a casual drag" inject visible motion.
                const dvx = (dx * SIM_RES / Math.max(dt, 1e-3)) * 0.05 * splatForce;
                const dvy = (dy * SIM_RES / Math.max(dt, 1e-3)) * 0.05 * splatForce;
                // Palette mix driven by pointer position so different sweeps
                // drop different colours.
                const t = ((input.x * 1.3 + input.y * 0.7) % 1 + 1) % 1;
                const col = paletteAt(t, palette);
                dropSplat(ix, iy, dvx, dvy, col, splatRadius * 0.25);
            }
        }
        lastInputRef.current = { x: ix, y: iy, active: input.active };
        // Ambient stir — slow wandering splats so the field never goes dead.
        const stir = stirRef.current;
        if (!reducedMotion && ambientStir > 0) {
            stir.t += dt;
            // Three slow Lissajous-like wanderers at different frequencies.
            const aT = stir.t * 0.27;
            const bT = stir.t * 0.19;
            const cT = stir.t * 0.23;
            stir.a.x = 0.5 + 0.32 * Math.sin(aT * 1.0 + 0.3);
            stir.a.y = 0.5 + 0.28 * Math.cos(aT * 0.7 + 1.7);
            stir.b.x = 0.5 + 0.30 * Math.cos(bT * 0.9 + 2.1);
            stir.b.y = 0.5 + 0.32 * Math.sin(bT * 1.1 + 0.8);
            stir.c.x = 0.5 + 0.34 * Math.sin(cT * 1.3 + 4.2);
            stir.c.y = 0.5 + 0.30 * Math.cos(cT * 0.8 + 2.9);
            // Tangential push so each wanderer carves a curl instead of just
            // pushing radially.
            const push = ambientStir * 8.0;
            const splatPt = (pt, vx, vy, huePhase) => {
                const col = paletteAt((pt.hue + huePhase) % 1, palette);
                dropSplat(pt.x, pt.y, vx, vy, col, splatRadius * 0.35);
            };
            splatPt(stir.a, Math.cos(aT) * push, Math.sin(aT) * push, elapsed * 0.04);
            splatPt(stir.b, -Math.sin(bT * 0.9) * push, Math.cos(bT * 0.9) * push, 0.33 + elapsed * 0.04);
            splatPt(stir.c, Math.sin(cT * 1.1) * push, -Math.cos(cT * 1.1) * push, 0.66 + elapsed * 0.04);
        }
        // ── 3. Divergence ──
        runPass('divergence', r.divergence, () => {
            const u = r.uniforms.divergence;
            bindTex(u.u_velocity, 0, r.velocity[r.velRead].tex);
        });
        // ── 4. Pressure solve — Jacobi iterations ──
        // Start from 0-pressure (encoded 0.5).
        clearFBO(gl, r.pressure[r.pressRead], 0.5, 0, 0, 1);
        for (let i = 0; i < PRESSURE_ITERS; i++) {
            const src = r.pressure[r.pressRead];
            const dst = r.pressure[1 - r.pressRead];
            runPass('jacobi', dst, () => {
                const u = r.uniforms.jacobi;
                bindTex(u.u_pressure, 0, src.tex);
                bindTex(u.u_divergence, 1, r.divergence.tex);
            });
            r.pressRead = 1 - r.pressRead;
        }
        // ── 5. Gradient subtract → divergence-free velocity ──
        {
            const src = r.velocity[r.velRead];
            const dst = r.velocity[1 - r.velRead];
            runPass('gradsub', dst, () => {
                const u = r.uniforms.gradsub;
                bindTex(u.u_pressure, 0, r.pressure[r.pressRead].tex);
                bindTex(u.u_velocity, 1, src.tex);
            });
            r.velRead = 1 - r.velRead;
        }
        // ── 6. Advect dye along corrected velocity ──
        {
            const src = r.dye[r.dyeRead];
            const dst = r.dye[1 - r.dyeRead];
            runPass('advect', dst, () => {
                const u = r.uniforms.advect;
                bindTex(u.u_source, 0, src.tex);
                bindTex(u.u_velocity, 1, r.velocity[r.velRead].tex);
                gl.uniform1f(u.u_dt, dt * flowSpeed * 60);
                gl.uniform1f(u.u_dissipation, dyeDissipation);
                gl.uniform1f(u.u_isVelocity, 0);
            });
            r.dyeRead = 1 - r.dyeRead;
        }
        // ── 7. Display pass to screen ──
        {
            const program = r.programs.display;
            gl.useProgram(program);
            bindQuad(program);
            const u = r.uniforms.display;
            bindTex(u.u_dye, 0, r.dye[r.dyeRead].tex);
            gl.uniform3f(u.u_bgColor, bgVec[0], bgVec[1], bgVec[2]);
            gl.uniform1f(u.u_glow, glow);
            gl.uniform1f(u.u_exposure, exposure);
            gl.uniform1f(u.u_time, elapsed);
            gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, canvas.width, canvas.height);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
        }
    });
    return (_jsxs(_Fragment, { children: [_jsx("crazygl-stage", { style: { background: backgroundColor }, children: _jsx("canvas", { ref: canvasRef, className: "crazygl-neon-fluid-canvas", "aria-hidden": "true" }) }), _jsx("crazygl-content", { children: content.node })] }));
}
// 3-stop palette parameterised by t ∈ 0..1.
function paletteAt(t, palette) {
    const u = ((t % 1) + 1) % 1;
    const [a, b, c] = palette;
    if (u < 0.5) {
        const k = u * 2;
        return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
    }
    const k = (u - 0.5) * 2;
    return [b[0] + (c[0] - b[0]) * k, b[1] + (c[1] - b[1]) * k, b[2] + (c[2] - b[2]) * k];
}
export default function NeonFluid(props) {
    return _jsx(CrazyGLWrapper, { hero: NeonFluidHero, metadata: metadata, ...props });
}
export { metadata };
