import { NextRequest, NextResponse } from 'next/server';

const FORTYGUARD_MCP_URL = 'https://tos-mcp.app.fortyguard.com/mcp';

// Allow-list only the tools your frontend is permitted to invoke
const ALLOWED_TOOLS = new Set([
  'env_params',
  'heatmap',
  'heatmap_read',
  'credit_balance',
]);

export async function POST(req: NextRequest) {
  const apiKey =process.env.FORTYGUARD_API_KEY;
  console.log('FORTYGUARD_API_KEY:',apiKey ? 'configured' : 'not configured');
  if (!apiKey) {
    return NextResponse.json(
      { ok: false, error: 'FORTYGUARD_API_KEY is not configured on the server.' },
      { status: 500 }
    );
  }

  let body: { tool?: string; arguments?: Record<string, unknown> };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: 'Invalid JSON body.' }, { status: 400 });
  }

  const { tool, arguments: toolArgs = {} } = body;
  if (!tool || !ALLOWED_TOOLS.has(tool)) {
    return NextResponse.json(
      { ok: false, error: `Tool "${tool ?? ''}" is missing or not allowed.` },
      { status: 400 }
    );
  }

  try {
    const mcpRes = await fetch(FORTYGUARD_MCP_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: {
          name: tool,
          arguments: toolArgs,
        },
      }),
    });

    if (!mcpRes.ok) {
      const errText = await mcpRes.text();
      return NextResponse.json(
        { ok: false, error: `FortyGuard MCP error (${mcpRes.status}): ${errText}` },
        { status: mcpRes.status }
      );
    }

    // Handle either JSON or SSE ("data: {...}") Streamable HTTP responses
    const contentType = mcpRes.headers.get('content-type') || '';
    let rpcPayload: any;

    if (contentType.includes('text/event-stream')) {
      const rawText = await mcpRes.text();
      const dataLine = rawText
        .split('\n')
        .find((line) => line.startsWith('data:'));
      if (!dataLine) {
        return NextResponse.json(
          { ok: false, error: 'Empty SSE stream returned from MCP server.' },
          { status: 502 }
        );
      }
      rpcPayload = JSON.parse(dataLine.replace(/^data:\s*/, ''));
    } else {
      rpcPayload = await mcpRes.json();
      console.log('MCP JSON response:', rpcPayload);
    }



    if (rpcPayload.error) {
      return NextResponse.json(
        { ok: false, error: rpcPayload.error.message || 'JSON-RPC error', raw: rpcPayload.error },
        { status: 502 }
      );
    }

    // Unwrap FortyGuard's inner JSON string inside result.content[0].text
    const textBlock = rpcPayload.result?.content?.[0]?.text;
    if (typeof textBlock === 'string') {
      try {
        const parsedInner = JSON.parse(textBlock);
        return NextResponse.json(parsedInner);
      } catch {
        // Fallback if textBlock is plain text rather than JSON
        return NextResponse.json({
          ok: !rpcPayload.result?.isError,
          result: {
            tool,
            value: rpcPayload.result?.structuredContent ?? textBlock,
          },
        });
      }
    }

    return NextResponse.json({
      ok: !rpcPayload.result?.isError,
      result: {
        tool,
        value: rpcPayload.result?.structuredContent ?? rpcPayload.result,
      },
    });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || 'Failed to reach FortyGuard MCP server.' },
      { status: 502 }
    );
  }
}