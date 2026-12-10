// Source — smart-HTTP Git transport.
//
// Serves Git repositories over HTTP using Git's own `git http-backend` CGI
// program. Source never reimplements the packfile/network protocol; it maps an
// HTTP request to a bare repository and delegates to Git. This is the seam that
// makes `git clone https://…` and `git push https://…` work for real
// contributors without requiring them to understand Source concepts.
//
// Responsibilities:
//   Git   — packfile/network protocol, ref advertisement, object transfer.
//   Source — URL → repository mapping, tenant isolation, (future) authN/authZ.

import { spawn } from 'node:child_process';

const gitHostEnvironment = [
  'PATH', 'HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot',
  'LANG', 'LC_ALL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL',
];

// Parse a CGI response (headers, blank line, body) into {status, headers, body}.
// `git http-backend` writes a `Status:` header plus normal headers, then a blank
// line, then the (possibly binary) body.
function parseCgiResponse(raw) {
  const crlf = raw.indexOf('\r\n\r\n');
  const lf = raw.indexOf('\n\n');
  let headerEnd;
  let bodyStart;
  if (crlf >= 0 && (lf < 0 || crlf <= lf)) {
    headerEnd = crlf;
    bodyStart = crlf + 4;
  } else if (lf >= 0) {
    headerEnd = lf;
    bodyStart = lf + 2;
  } else {
    headerEnd = raw.length;
    bodyStart = raw.length;
  }
  const headerText = raw.slice(0, headerEnd).toString('utf8');
  const body = raw.slice(bodyStart);
  const headers = {};
  let status = 200;
  for (const line of headerText.split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    if (k === 'status') {
      const m = v.match(/^(\d+)/);
      if (m) status = parseInt(m[1], 10);
    } else {
      headers[k] = v;
    }
  }
  return { status, headers, body };
}

// Serve a single Git smart-HTTP request via `git http-backend`.
//
//   projectRoot — absolute path to the directory containing bare repos
//   pathInfo    — repo path + service, e.g. "/R1.git/info/refs"
//   queryString — raw query string (no leading "?"), e.g. "service=git-upload-pack"
//   method      — "GET" or "POST"
//   contentType — request Content-Type (for POST)
//   body        — request body Buffer (for POST)
//   input       — optional readable request stream; used for bounded streaming
//                 of packfiles without buffering the full upload in memory
//   remoteUser  — authenticated principal (empty for anonymous MVP)
//   remoteAddr  — client address (for reflog identification)
//   headers     — request headers (for Git-Protocol passthrough)
//
// Resolves to { status, headers, body, stderr, exitCode }. When `stream` is
// provided, CGI headers and body chunks are delivered incrementally through
// the callbacks, preserving backpressure and avoiding packfile-sized buffers.
export function gitHttpBackend({
  projectRoot,
  hooksPath = null,
  protectedRef = '',
  pathInfo,
  queryString = '',
  method = 'GET',
  contentType = '',
  body = null,
  remoteUser = '',
  remoteAddr = '',
  headers = {},
  stream = null,
  maxOutputBytes = 512 * 1024 * 1024,
  input = null,
  maxInputBytes = 100 * 1024 * 1024,
  contentLength = null,
  abortSignal = null,
  timeoutMs = 120_000,
  maxStderrBytes = 1024 * 1024,
  spawnProcess = spawn,
}) {
  return new Promise((resolve, reject) => {
    // Git and repository hooks receive CGI metadata and host runtime settings.
    // Source's service credentials and ambient Git repository overrides stay in
    // the parent process.
    const host = Object.fromEntries(gitHostEnvironment
      .filter((key) => process.env[key] !== undefined)
      .map((key) => [key, process.env[key]]));
    const env = {
      ...host,
      GIT_PROJECT_ROOT: projectRoot,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: pathInfo,
      QUERY_STRING: queryString,
      REQUEST_METHOD: method,
      CONTENT_TYPE: contentType,
      CONTENT_LENGTH: String(contentLength ?? (body ? body.length : 0)),
      REMOTE_ADDR: remoteAddr,
    };
    if (remoteUser) env.REMOTE_USER = remoteUser;
    // Protocol v2 negotiation: the client sends `Git-Protocol: version=2`.
    // `git http-backend` copies HTTP_GIT_PROTOCOL into GIT_PROTOCOL.
    if (headers['git-protocol']) env.HTTP_GIT_PROTOCOL = headers['git-protocol'];

    const child = spawnProcess('git', ['--no-replace-objects', ...(hooksPath ? ['-c', `core.hooksPath=${hooksPath}`] : []), '-c', 'receive.hideRefs=refs/source/', '-c', 'receive.hideRefs=refs/replace/', ...(protectedRef ? ['-c', `receive.hideRefs=${protectedRef}`] : []), 'http-backend'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    let stderrBytes = 0;
    let onInputData;
    let headerTail = Buffer.alloc(0);
    let streamed = false;
    let settled = false;
    let inputBytes = 0;
    let timeout;

    const emitBody = (chunk) => {
      if (!chunk.length || stream.onBody?.(chunk) !== false) return;
      child.stdout.pause();
      stream.onDrain?.(() => child.stdout.resume());
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      cleanup();
      stream?.onError?.(error);
      child.kill('SIGTERM');
      reject(error);
    };

    const onAbort = () => fail(new Error('Git request was aborted'));
    const cleanup = () => {
      abortSignal?.removeEventListener('abort', onAbort);
      if (input) {
        input.unpipe(child.stdin);
        if (onInputData) input.removeListener('data', onInputData);
        input.removeListener('error', fail);
      }
    };
    child.stdin.on('error', fail);
    if (abortSignal?.aborted) {
      fail(new Error('Git request was aborted'));
      return;
    }
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    timeout = setTimeout(() => fail(new Error('Git request timed out')), Math.max(1, timeoutMs));
    timeout.unref?.();

    const containsHeaderEnd = (chunk) => chunk.includes('\r\n\r\n') || chunk.includes('\n\n');
    const consumeHeaders = (chunk) => {
      // Retain only the suffix that could begin a split separator. Copy and
      // parse the complete header exactly once, when its terminator arrives.
      stdout.push(chunk);
      const boundary = Buffer.concat([headerTail, chunk.subarray(0, 3)]);
      if (!containsHeaderEnd(boundary) && !containsHeaderEnd(chunk)) {
        headerTail = (chunk.length >= 3 ? chunk : boundary).subarray(-3);
        return;
      }
      const parsed = parseCgiResponse(Buffer.concat(stdout, outputBytes));
      stdout.length = 0;
      headerTail = Buffer.alloc(0);
      stream.onHeaders?.(parsed);
      streamed = true;
      emitBody(parsed.body);
    };

    child.stdout.on('data', (c) => {
      if (settled) return;
      outputBytes += c.length;
      if (outputBytes > maxOutputBytes) {
        fail(new Error('Git response exceeded configured output limit'));
        return;
      }
      if (!stream) {
        stdout.push(c);
        return;
      }
      if (!streamed) consumeHeaders(c);
      else emitBody(c);
    });
    child.stderr.on('data', (c) => {
      if (settled) return;
      stderrBytes += c.length;
      if (stderrBytes > maxStderrBytes) return fail(new Error('Git stderr exceeded configured output limit'));
      stderr.push(c);
    });
    child.on('error', fail);
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      cleanup();
      const errorText = Buffer.concat(stderr).toString('utf8');
      if (stream) {
        if (!streamed && stdout.length) {
          const parsed = parseCgiResponse(Buffer.concat(stdout, outputBytes));
          stream.onHeaders?.(parsed);
          if (parsed.body.length) emitBody(parsed.body);
        }
        stream.onEnd?.({ exitCode: code, outputBytes, stderr: errorText });
        resolve({ status: streamed ? 200 : 502, headers: {}, body: null, streamed: true, stderr: errorText, exitCode: code, outputBytes });
        return;
      }
      const parsed = parseCgiResponse(Buffer.concat(stdout));
      parsed.stderr = errorText;
      parsed.exitCode = code;
      parsed.outputBytes = outputBytes;
      resolve(parsed);
    });
    if (input) {
      onInputData = (chunk) => {
        inputBytes += chunk.length;
        if (inputBytes > maxInputBytes) {
          input.unpipe(child.stdin);
          input.destroy();
          fail(new Error('Git request body exceeded configured input limit'));
        }
      };
      input.on('data', onInputData);
      input.on('error', fail);
      input.pipe(child.stdin);
    } else {
      if (body) child.stdin.write(body);
      child.stdin.end();
    }
  });
}
