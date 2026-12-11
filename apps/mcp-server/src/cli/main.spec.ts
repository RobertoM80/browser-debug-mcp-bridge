import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getSkillInstructions } from './agent-instructions';
import * as auth from './auth';
import { PACKAGE_VERSION } from '../version';
import {
  getBaseUrl,
  getCliErrorGuidance,
  isLiveSession,
  parseArgs,
  parseJsonObject,
  parseToolArguments,
  run,
  withItemLimit,
} from './main';

describe('bdmcp CLI parsing', () => {
  it('tells agents which package installs bdmcp before using it', () => {
    const instructions = getSkillInstructions();

    expect(instructions).toContain('bdmcp --help');
    expect(instructions).toContain('npm i -g browser-debug-mcp-bridge');
    expect(instructions.indexOf('npm i -g browser-debug-mcp-bridge')).toBeLessThan(instructions.indexOf('bdmcp health'));
    expect(instructions).toContain('node scripts/browser-debug-cli.cjs');
  });

  it('parses command words and long options', () => {
    const parsed = parseArgs(['tool', 'run', 'list_sessions', '--json-args', '{"limit":10}', '--json']);

    expect(parsed.command).toEqual(['tool', 'run', 'list_sessions']);
    expect(parsed.options['json-args']).toBe('{"limit":10}');
    expect(parsed.options.json).toBe(true);
  });

  it('resolves bridge base URL from options', () => {
    expect(getBaseUrl({ port: '9876' })).toBe('http://127.0.0.1:9876');
    expect(getBaseUrl({ 'base-url': 'http://127.0.0.1:9000/' })).toBe('http://127.0.0.1:9000');
  });

  it('parses JSON object arguments and item limits', () => {
    expect(parseJsonObject('{"limit":5}', 'args')).toEqual({ limit: 5 });
    expect(withItemLimit({ sessionId: 's1' }, { limit: '3' })).toEqual({
      sessionId: 's1',
      limit: 3,
    });
  });

  it('reads tool arguments from --args-file without dropping numeric values', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'bdmcp-cli-'));
    const argsFile = join(tempRoot, 'args.json');
    writeFileSync(argsFile, JSON.stringify({
      sessionId: 'sess-1',
      targetUrl: 'https://example.com/products',
      maxBodyBytes: 2_000_000,
    }), 'utf8');

    expect(parseToolArguments({ 'args-file': argsFile })).toEqual({
      sessionId: 'sess-1',
      targetUrl: 'https://example.com/products',
      maxBodyBytes: 2_000_000,
    });
  });

  it.each([
    {
      label: 'warns when a generic tool does not support a byte limit',
      toolName: 'get_page_state',
      command: ['tool', 'run', 'get_page_state', '--session', 's1'],
      schemaKey: 'maxItems',
    },
    {
      label: 'warns for the page-state shortcut too',
      toolName: 'get_page_state',
      command: ['page-state', 's1'],
      schemaKey: 'maxItems',
    },
    {
      label: 'passes maxResponseBytes to tools that support it',
      toolName: 'get_console_events',
      command: ['tool', 'run', 'get_console_events', '--session', 's1'],
      schemaKey: 'maxResponseBytes',
    },
    {
      label: 'passes maxBytes to tools that support it',
      toolName: 'get_dom_document',
      command: ['tool', 'run', 'get_dom_document', '--session', 's1'],
      schemaKey: 'maxBytes',
    },
  ])('$label without changing JSON output', async ({ toolName, command, schemaKey }) => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      String(url).endsWith('/cli/tools')
        ? Response.json({
            tools: [{ name: toolName, inputSchema: { properties: { [schemaKey]: {} } } }],
          })
        : Response.json({ response: { responseBytes: 6275 } }),
    );
    const token = vi.spyOn(auth, 'ensureCliToken').mockReturnValue('test-token');
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    try {
      await run(parseArgs([...command, '--max-bytes', '2000', '--json']));

      expect(stdout).toHaveBeenCalledWith(`${JSON.stringify({ responseBytes: 6275 }, null, 2)}\n`);
      const request = fetch.mock.lastCall;
      expect(request?.[0]).toEqual(expect.stringMatching(new RegExp(`/cli/tools/${toolName}$`, 'u')));
      const args = parseJsonObject(String(request?.[1]?.body), 'request body').arguments;
      if (schemaKey === 'maxItems') {
        expect(args).toEqual({ sessionId: 's1' });
        expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/--max-bytes ignored: get_page_state.*maxItems/u));
      } else {
        expect(args).toEqual({ sessionId: 's1', [schemaKey]: 2000 });
        expect(stderr).not.toHaveBeenCalled();
      }
    } finally {
      fetch.mockRestore();
      token.mockRestore();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it('recognizes live sessions from list_sessions metadata', () => {
    expect(isLiveSession({ liveConnection: { connected: true } })).toBe(true);
    expect(isLiveSession({ liveConnection: { connected: false } })).toBe(false);
    expect(isLiveSession({})).toBe(false);
  });

  it('diagnoses a healthy legacy bridge that does not expose CLI routes', async () => {
    const server = createServer((request, response) => {
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/health') {
        response.end(JSON.stringify({ status: 'ok', database: 'connected', version: '1.10.0' }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ statusCode: 404, error: 'Not Found' }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Test server did not expose a TCP port');
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);

    try {
      let cliError: unknown;
      try {
        await run(parseArgs(['health', '--base-url', baseUrl]));
      } catch (error) {
        cliError = error;
      }

      expect(cliError).toBeInstanceOf(Error);
      expect(write).toHaveBeenCalledWith(
        `Bridge: ok (server 1.10.0, cli ${PACKAGE_VERSION})\n`,
      );
      expect(write).toHaveBeenCalledWith(expect.stringContaining('CLI API: unavailable'));
      await expect(getCliErrorGuidance(baseUrl, cliError)).resolves.toContain(
        'running bridge is healthy but does not expose the CLI API',
      );
    } finally {
      write.mockRestore();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('keeps startup guidance for failures that are not CLI route mismatches', async () => {
    await expect(getCliErrorGuidance('http://127.0.0.1:8065', new Error('connection refused')))
      .resolves.toContain('If the bridge is not running');
  });
});
