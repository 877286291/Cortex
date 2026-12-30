"use client";

import {useEffect, useRef} from "react";

// Each vertex is a sample on the same folded surface as the WebP posters.
// The column drift moves the particles along it, while travelling waves
// change the height at a slower rate. No per-frame particle buffers.
const vertex = `#version 300 es
precision highp float;
uniform bool cover;
uniform ivec2 grid;
uniform bool light;
uniform bool flipY;
uniform float time;
uniform float scale;
out float ink;

float hash(uint n) {
  n = (n ^ (n >> 16)) * 0x7feb352du;
  n = (n ^ (n >> 15)) * 0x846ca68bu;
  return float(n ^ (n >> 16)) / 4294967296.;
}

void main() {
  int cols = grid.x;
  int rows = grid.y;
  int id = gl_VertexID;
  uint seed = uint(id) * 4u;
  float grain = hash(seed + 1u);
  float scatter = hash(seed + 2u);
  float depth = hash(seed + 3u);
  float size;
  float intensity;
  float tone;
  vec2 pos;

  if (id >= cols * rows) {
    // Stationary, faint dust behind the login wave.
    pos = vec2(grain, scatter);
    tone = .54;
    intensity = .42 * pow(depth, 5.);
    size = 2. + grain * 3.;
  } else {
    float v = float(id / cols) / float(rows);
    float speed = cover ? .007 : .005;
    float drift = time * speed + .004 * sin(5.*v - .17*time);
    float u = fract(float(id % cols) / float(cols) + drift) * 1.16 - .08;
    float x = u + .023*sin(9.*u + 5.*v) - .064*(v - .5);
    float phase = (cover ? .31 : .23) * time;
    float swell = sin(5.*x - phase + 2.3*v);
    float y = cover
      ? .40 + .214*v - .133*sin(6.7*x - 1.45 + 4.8*v - .32*swell)
        + .054*cos(9.*x + 5.*v) + .034*sin(7.*v + 9.*x + .3) + .017*sin(10.*v - 6.*x)
      : .41 + .19*v - .228*sin(8.*x - 1.9 + 3.6*v - .24*swell)
        + .048*cos(9.*x + 5.*v) + .051*sin(7.*v + 9.*x + .3) + .031*sin(10.*v - 6.*x);
    y += (cover ? .03 : .05) * sin(7.*x - phase + 4.*v);
    if (scatter < .18) y += (depth - .5) * .21 * pow(scatter/.18, 3.);
    pos = vec2(x, y);

    float crest = .5 + .5*cos(15.*v + 5.*x - .5*swell);
    float sheen = .5 + .5*sin(7.*x + 4.*v - .7);
    tone = light ? mix(.74, .46, sheen) : mix(.29, .83, sheen);
    intensity = (.36 + 1.45*grain*grain) * (.33 + .13*cos(6.*v + 7.*x) + .75*pow(crest, 6.));
    size = (cover ? 5.0 : 6.3) * (1. + .67*v);
    if (grain > .975) {
      size *= 1.35;
      intensity *= 1.6;
    }
    if (!cover) {
      float fade = smoothstep(0., .26, min(x, 1.-x)) * smoothstep(0., .14, min(y, 1.-y));
      intensity *= (light ? 1.45 : 1.25) * fade;
    }
  }
  gl_Position = vec4(pos * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
  // Pixel pack buffers start at the bottom, ImageData starts at the top.
  if (flipY) gl_Position.y = -gl_Position.y;
  // Keep small dots antialiased at low pixel ratios without adding energy.
  gl_PointSize = max(3., size * scale);
  float coverage = size * scale / gl_PointSize;
  ink = tone * intensity * coverage * coverage;
}`;

const fragment = `#version 300 es
precision highp float;
in float ink;
out vec4 pixel;

void main() {
  vec2 d = gl_PointCoord - .5;
  float r = dot(d, d);
  float falloff = exp(-23.*r) + .08*exp(-6.*r);
  pixel = vec4(vec3(1. - exp(-ink * falloff)), 1.);
}`;

function makeProgram(gl: WebGL2RenderingContext) {
  const program = gl.createProgram();
  if (!program) return null;
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(type);
    if (!shader) {
      gl.deleteProgram(program);
      return null;
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

// Chromium presents software WebGL canvases with a blocking readback. Keep
// those off the DOM and transfer completed frames to a visible 2D canvas.
// Hardware renderers can present the original canvas directly.
function softwareOutput(gl: WebGL2RenderingContext) {
  const info = gl.getExtension("WEBGL_debug_renderer_info");
  const renderer = gl.getParameter(info?.UNMASKED_RENDERER_WEBGL ?? gl.RENDERER);
  if (!/SwiftShader|llvmpipe|softpipe|Software Rasterizer|Microsoft Basic Render Driver/i.test(renderer)) {
    return null;
  }
  return document.createElement("canvas").getContext("2d", {alpha: false});
}

function frameQueue(gl: WebGL2RenderingContext, output: CanvasRenderingContext2D) {
  const {drawingBufferWidth: width, drawingBufferHeight: height} = gl;
  const pixels = output.createImageData(width, height);
  // One frame can be in flight while the preceding one is being displayed.
  const buffers: WebGLBuffer[] = [];
  const pending: {buffer: WebGLBuffer; fence: WebGLSync}[] = [];
  return {
    present() {
      const next = pending[0];
      if (!next) return;
      // Poll without waiting on the UI thread.
      const status = gl.clientWaitSync(next.fence, 0, 0);
      if (status === gl.TIMEOUT_EXPIRED) return;

      pending.shift();
      gl.deleteSync(next.fence);
      buffers.push(next.buffer);
      if (status === gl.WAIT_FAILED) return;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, next.buffer);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels.data);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      // Keep the previous image visible until the first resized frame is ready.
      if (output.canvas.width !== width) output.canvas.width = width;
      if (output.canvas.height !== height) output.canvas.height = height;
      output.putImageData(pixels, 0, 0);
      if (!output.canvas.hasAttribute("data-ready")) output.canvas.setAttribute("data-ready", "");
    },
    get full() {
      return pending.length >= 2;
    },
    submit() {
      // Allocate on first use. A fence also snapshots any unused READ buffers.
      const spare = buffers.pop();
      const buffer = spare ?? gl.createBuffer();
      if (!buffer) return;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      if (!spare) gl.bufferData(gl.PIXEL_PACK_BUFFER, pixels.data.byteLength, gl.STREAM_READ);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (fence) pending.push({buffer, fence});
      else buffers.push(buffer);
      gl.flush();
    },
    dispose() {
      for (const {buffer, fence} of pending) {
        gl.deleteSync(fence);
        gl.deleteBuffer(buffer);
      }
      for (const buffer of buffers) gl.deleteBuffer(buffer);
    },
  };
}

export function ParticleWave({cover = false}: {cover?: boolean}) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const host = ref.current!;
    const canvas = document.createElement("canvas");
    let output: CanvasRenderingContext2D | null = null;
    let queue: ReturnType<typeof frameQueue> | null = null;
    const columns = cover ? 350 : 148;
    const rows = cover ? 260 : 79;
    const dust = cover ? 4200 : 0;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let visible = false;
    let frame = 0;
    let elapsed = 0;
    let previous = 0;
    let program: WebGLProgram | null = null;
    let gl: WebGL2RenderingContext | null = null;
    let time: WebGLUniformLocation | null = null;
    let light: WebGLUniformLocation | null = null;

    function draw(now: number) {
      frame = requestAnimationFrame(draw);
      if (!gl || !program) return;
      queue?.present();
      if (queue?.full || now - previous < 32) return;
      if (previous) elapsed += Math.min(now - previous, 100) / 1000;
      previous = now;
      const onWhite = !cover && !document.documentElement.classList.contains("dark");
      // Multiply ink on white and screen light on dark backgrounds.
      if (onWhite) {
        gl.clearColor(1, 1, 1, 1);
        gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_COLOR);
      } else {
        const shade = (cover ? 11 : 22) / 255;
        gl.clearColor(shade, shade, shade, 1);
        gl.blendFunc(gl.ONE_MINUS_DST_COLOR, gl.ONE);
      }
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.uniform1f(time, elapsed);
      gl.uniform1i(light, Number(onWhite));
      gl.drawArrays(gl.POINTS, 0, columns * rows + dust);
      if (queue) queue.submit();
      else if (!canvas.hasAttribute("data-ready")) canvas.setAttribute("data-ready", "");
    }

    function sync() {
      cancelAnimationFrame(frame);
      previous = 0;
      queue?.dispose();
      queue = null;
      if (motion.matches) (output?.canvas ?? canvas).removeAttribute("data-ready");
      if (!visible || document.hidden || motion.matches || !host.clientWidth) return;
      if (!program) {
        gl = canvas.getContext("webgl2", {alpha: false, antialias: false, depth: false});
        if (!gl || gl.isContextLost()) return;
        program = makeProgram(gl);
        if (!program) return;
        output = softwareOutput(gl);
        host.replaceChildren(output?.canvas ?? canvas);
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, "flipY"), Number(output !== null));
        gl.enable(gl.BLEND);
        gl.uniform1i(gl.getUniformLocation(program, "cover"), Number(cover));
        gl.uniform2i(gl.getUniformLocation(program, "grid"), columns, rows);
        time = gl.getUniformLocation(program, "time");
        light = gl.getUniformLocation(program, "light");
      }
      if (!gl) return;
      const width = cover ? 1600 : 1080;
      const height = cover ? 2000 : 360;
      // Slight supersampling keeps subpixel dots stable on standard displays.
      const ratio = Math.max(cover ? 1.25 : 2, window.devicePixelRatio);
      const scale = Math.min(1, ratio * Math.max(host.clientWidth / width, host.clientHeight / height));
      if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
      if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
      if (output) queue = frameQueue(gl, output);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform1f(gl.getUniformLocation(program, "scale"), scale);
      frame = requestAnimationFrame(draw);
    }

    function lost(event: Event) {
      event.preventDefault();
      cancelAnimationFrame(frame);
      program = null;
      queue = null;
      (output?.canvas ?? canvas).removeAttribute("data-ready");
    }

    const intersection = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      sync();
    });
    const resize = new ResizeObserver(sync);
    intersection.observe(host);
    resize.observe(host);
    motion.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    canvas.addEventListener("webglcontextlost", lost);
    canvas.addEventListener("webglcontextrestored", sync);
    return () => {
      cancelAnimationFrame(frame);
      intersection.disconnect();
      resize.disconnect();
      motion.removeEventListener("change", sync);
      document.removeEventListener("visibilitychange", sync);
      canvas.removeEventListener("webglcontextlost", lost);
      canvas.removeEventListener("webglcontextrestored", sync);
      queue?.dispose();
      if (gl && program) gl.deleteProgram(program);
      host.replaceChildren();
    };
  }, [cover]);

  return (
    <div ref={ref} aria-hidden="true" className={cover ? "cortex-wave-cover" : "cortex-wave"} />
  );
}
