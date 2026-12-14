import assert from "node:assert/strict";
import test from "node:test";
import { withTestContext } from "./lib/harness.js";

const BACKENDS = {
  chat: "chat/completions",
  responses: "responses",
  messages: "messages"
};

function sseFrames(protocol, events) {
  return events.map((event) => {
    if (typeof event === "string") return `data: ${event}\n\n`;
    const prefix = protocol === "messages" ? `event: ${event.type}\n` : "";
    return `${prefix}data: ${JSON.stringify(event)}\n\n`;
  }).join("");
}

function parseSse(text) {
  return text.split("\n\n").flatMap((block) => {
    const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
    if (!data || data === "[DONE]") return [];
    return [JSON.parse(data)];
  });
}

async function withFidelityContext(run) {
  let script = null;
  await withTestContext(async (ctx) => {
    const config = await ctx.readConfigFile();
    for (const [slug, backend] of Object.entries(BACKENDS)) {
      config.models.push({
        id: `fidelity-${slug}`,
        targetModel: `fidelity-${slug}-deployment`,
        upstream: "mock-foundry",
        pricingRef: slug === "messages" ? "claude-sonnet-4-6" : "gpt-5-mini",
        routes: { "*": backend }
      });
    }
    const save = async (next) => {
      const saved = await ctx.adminRequest("/admin/api/config", {
        method: "PUT",
        headers: { "x-aoai-admin-csrf": "1" },
        json: next
      });
      assert.equal(saved.status, 200, saved.text);
    };
    await save(config);
    await run({
      ctx,
      setUpstream(factory) {
        script = factory;
      },
      async setProtocolShim(patch) {
        const next = await ctx.readConfigFile();
        next.compatibility = {
          ...(next.compatibility || {}),
          protocolShim: { ...(next.compatibility?.protocolShim || {}), ...patch }
        };
        await save(next);
      },
      upstreamCalls(model) {
        return ctx.upstreamRequests.filter((item) => item.body?.model === model);
      }
    });
  }, {
    upstreamHandler({ req, res, body }) {
      if (!script || !String(body?.model).startsWith("fidelity-")) return false;
      const protocol = req.url.endsWith("/messages") ? "messages" : req.url.endsWith("/responses") ? "responses" : "chat";
      const { json, events, status = 200 } = script({ body, protocol });
      const streaming = body.stream && status < 400;
      res.writeHead(status, { "content-type": streaming ? "text/event-stream" : "application/json" });
      res.end(streaming ? sseFrames(protocol, events) : JSON.stringify(json));
      return true;
    }
  });
}

function messagesToolStream(blocks) {
  const model = "fidelity-messages-deployment";
  const events = [{
    type: "message_start",
    message: {
      id: "msg_tool_stream",
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 0 }
    }
  }];
  blocks.forEach((block, index) => {
    events.push({
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: block.id, name: block.name, input: {} }
    });
    for (const partial_json of block.deltas) {
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push(
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 7 } },
    { type: "message_stop" }
  );
  return { events };
}

function chatCompletion(finishReason) {
  const model = "fidelity-chat-deployment";
  const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
  return {
    json: {
      id: "chatcmpl-fidelity",
      object: "chat.completion",
      created: 1,
      model,
      choices: [{ index: 0, message: { role: "assistant", content: "partial" }, finish_reason: finishReason }],
      usage
    },
    events: [
      {
        id: "chatcmpl-fidelity",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }]
      },
      {
        id: "chatcmpl-fidelity",
        object: "chat.completion.chunk",
        created: 1,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        usage
      },
      "[DONE]"
    ]
  };
}

const lookupTool = {
  type: "function",
  function: { name: "lookup", parameters: { type: "object", properties: { city: { type: "string" } } } }
};

test("Messages tool_use stream to Chat sends tool id and name once, then arguments-only deltas", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, upstreamCalls }) => {
    setUpstream(() => messagesToolStream([{ id: "toolu_1", name: "lookup", deltas: ['{"city":', '"Paris"}'] }]));
    const result = await ctx.publicRequest("/v1/chat/completions", {
      method: "POST",
      json: {
        model: "fidelity-messages",
        stream: true,
        max_tokens: 64,
        tools: [lookupTool],
        messages: [{ role: "user", content: "weather" }]
      }
    });
    assert.equal(result.status, 200, result.text);
    assert.equal((result.text.match(/data: \[DONE\]/g) || []).length, 1);
    const toolDeltas = parseSse(result.text)
      .flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls || []);
    assert.deepEqual(toolDeltas.map((delta) => delta.function.arguments), ["", '{"city":', '"Paris"}']);
    assert.deepEqual(toolDeltas[0], {
      index: 0,
      id: "toolu_1",
      type: "function",
      function: { name: "lookup", arguments: "" }
    });
    for (const delta of toolDeltas.slice(1)) {
      assert.deepEqual(Object.keys(delta).sort(), ["function", "index"]);
      assert.deepEqual(Object.keys(delta.function), ["arguments"]);
      assert.equal(delta.index, 0);
    }
    assert.equal(toolDeltas.map((delta) => delta.function.arguments).join(""), '{"city":"Paris"}');
    const finish = parseSse(result.text).flatMap((chunk) => chunk.choices || []).find((choice) => choice.finish_reason);
    assert.equal(finish?.finish_reason, "tool_calls");
    assert.equal(upstreamCalls("fidelity-messages-deployment").length, 1);
  });
});

test("Messages parallel tool_use blocks to Chat keep one start per tool and separate indexes", async () => {
  await withFidelityContext(async ({ ctx, setUpstream }) => {
    setUpstream(() => messagesToolStream([
      { id: "toolu_a", name: "lookup", deltas: ['{"city":', '"Paris"}'] },
      { id: "toolu_b", name: "lookup", deltas: ['{"city":"Rome"}'] }
    ]));
    const result = await ctx.publicRequest("/v1/chat/completions", {
      method: "POST",
      json: {
        model: "fidelity-messages",
        stream: true,
        max_tokens: 64,
        tools: [lookupTool],
        messages: [{ role: "user", content: "weather" }]
      }
    });
    assert.equal(result.status, 200, result.text);
    const toolDeltas = parseSse(result.text).flatMap((chunk) => chunk.choices?.[0]?.delta?.tool_calls || []);
    const starts = toolDeltas.filter((delta) => delta.id != null || delta.function?.name != null);
    assert.deepEqual(starts.map((delta) => [delta.index, delta.id, delta.function.name]), [
      [0, "toolu_a", "lookup"],
      [1, "toolu_b", "lookup"]
    ]);
    const argumentsByIndex = new Map();
    for (const delta of toolDeltas) {
      argumentsByIndex.set(delta.index, (argumentsByIndex.get(delta.index) || "") + delta.function.arguments);
    }
    assert.deepEqual([...argumentsByIndex], [[0, '{"city":"Paris"}'], [1, '{"city":"Rome"}']]);
  });
});

const toolTurn = (content) => [
  { role: "user", content: "weather" },
  {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"city":"Paris"}' } }]
  },
  { role: "tool", tool_call_id: "call_1", content }
];

function responsesCompleted() {
  const model = "fidelity-responses-deployment";
  const response = {
    id: "resp_fidelity",
    object: "response",
    created_at: 1,
    status: "completed",
    model,
    output: [{
      id: "msg_fidelity",
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: "ok", annotations: [] }]
    }],
    usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 }
  };
  return {
    json: response,
    events: [
      { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
      { type: "response.output_text.delta", item_id: "msg_fidelity", output_index: 0, content_index: 0, delta: "ok" },
      { type: "response.completed", response }
    ]
  };
}

test("Responses streams project each text part once from deltas, done events or the terminal snapshot", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim, upstreamCalls }) => {
    await setProtocolShim({ rejectLossyResponses: true });
    const response = responsesCompleted().json;
    const item = response.output[0];
    item.content.push({ type: "output_text", text: " part two" });
    response.output.push({ ...item, id: "msg_next", content: [{ type: "output_text", text: "!" }] });
    const part = { item_id: item.id, output_index: 0, content_index: 0 };
    const events = [
      { type: "response.output_text.delta", ...part, delta: "o" },
      { type: "response.output_text.done", ...part, text: "ok" },
      { type: "response.content_part.done", ...part, part: item.content[0] },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response }
    ];
    for (const client of ["chat/completions", "messages"]) {
      for (const start of [0, 1, 2, 3, 4]) {
        setUpstream(() => ({ events: events.slice(start) }));
        const { result, upstream } = await capture(ctx, upstreamCalls, `/v1/${client}`, {
          model: "fidelity-responses", stream: true, max_tokens: 32, messages: [{ role: "user", content: "test" }]
        }, "fidelity-responses-deployment");
        assert.equal(result.status, 200, result.text);
        assert.ok(upstream.url.endsWith("/responses"));
        assert.equal(upstream.body.stream, true);
        const frames = parseSse(result.text);
        const text = frames.map(frame => frame.choices?.[0]?.delta?.content ?? frame.delta?.text ?? "").join("");
        assert.equal(text, "ok part two!", `${client} from ${events[start].type}`);
        assert.equal(frames.filter(frame => frame.type === "message_stop" || frame.choices?.[0]?.finish_reason === "stop").length, 1);
      }
    }
  });
});

test("Messages tool blocks with no JSON deltas retain the input, including an empty object", async () => {
  await withFidelityContext(async ({ ctx, setUpstream }) => {
    const tools = messagesToolStream([
      { id: "a", name: "ping", deltas: [] },
      { id: "b", name: "lookup", deltas: [] },
      { id: "c", name: "lookup", deltas: ['{"city":"Rome"}'] }
    ]);
    tools.events.find(event => event.content_block?.id === "b").content_block.input = { city: "Paris" };
    setUpstream(() => tools);
    for (const client of ["chat/completions", "responses"]) {
      const result = await ctx.publicRequest(`/v1/${client}`, { method: "POST", json: {
        model: "fidelity-messages", stream: true, ...(client === "responses" ? { input: "test" } : { messages: [{ role: "user", content: "test" }] })
      } });
      assert.equal(result.status, 200, result.text);
      const frames = parseSse(result.text);
      const args = ["", "", ""];
      for (const frame of frames) {
        for (const tool of frame.choices?.[0]?.delta?.tool_calls || []) args[tool.index] += tool.function.arguments;
        if (frame.type === "response.function_call_arguments.delta") args[frame.output_index] += frame.delta;
      }
      assert.deepEqual(args, ["{}", '{"city":"Paris"}', '{"city":"Rome"}']);
      if (client === "responses") assert.deepEqual(frames.at(-1).response.output.map(call => call.arguments), args);
    }
  });
});

test("Messages cache-write TTL counters reach both JSON and SSE OpenAI clients", async () => {
  await withFidelityContext(async ({ ctx, setUpstream }) => {
    const fixture = messagesCompleted();
    const cache = { cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 100, ephemeral_1h_input_tokens: 50 } };
    Object.assign(fixture.json.usage, cache);
    Object.assign(fixture.events[0].message.usage, cache);
    setUpstream(() => fixture);
    for (const client of ["chat/completions", "responses"]) {
      const chat = client === "chat/completions";
      for (const stream of [false, true]) {
        const result = await ctx.publicRequest(`/v1/${client}`, { method: "POST", json: {
          model: "fidelity-messages", stream,
          ...(chat ? { messages: [{ role: "user", content: "test" }], ...(stream && { stream_options: { include_usage: true } }) } : { input: "test" })
        } });
        assert.equal(result.status, 200, result.text);
        const last = stream ? parseSse(result.text).at(-1) : result.json;
        assert.deepEqual((last.response ?? last).usage, chat
          ? { prompt_tokens: 153, completion_tokens: 2, total_tokens: 155, prompt_tokens_details: { cached_tokens: 0 } }
          : { input_tokens: 153, output_tokens: 2, total_tokens: 155, input_tokens_details: { cached_tokens: 0 } });
      }
    }
  });
});

test("Responses reasoning with only opaque content replays as redacted Messages data", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, upstreamCalls }) => {
    setUpstream(messagesCompleted);
    const { upstream, result } = await capture(ctx, upstreamCalls, "/v1/responses", {
      model: "fidelity-messages", input: [
        { role: "user", content: "hi" },
        { type: "reasoning", summary: [], encrypted_content: "opaque" },
        { type: "reasoning", summary: [{ type: "summary_text", text: "checked" }], encrypted_content: "signature" },
        { role: "user", content: "continue" }
      ]
    }, "fidelity-messages-deployment");
    assert.equal(result.status, 200, result.text);
    assert.ok(upstream.url.endsWith("/messages"));
    assert.deepEqual(upstream.body.messages[1].content, [
      { type: "redacted_thinking", data: "opaque" },
      { type: "thinking", thinking: "checked", signature: "signature" }
    ]);
  });
});

test("Chat tool-result text arrays reach the Responses upstream as function_call_output text", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim, upstreamCalls }) => {
    setUpstream(responsesCompleted);
    for (const strict of [false, true]) {
      await setProtocolShim({ rejectLossyRequests: strict });
      for (const stream of [false, true]) {
        for (const [content, expected] of [
          [[{ type: "text", text: "temp: " }, { type: "text", text: "22C" }], "temp: 22C"],
          [[{ type: "input_text", text: "answer=42" }], "answer=42"],
          [[{ type: "output_text", text: "answer=42" }], "answer=42"],
          [[{ type: "text", text: " a " }, { type: "output_text", text: "\nb" }, { type: "input_text", text: "" }, "!"], " a \nb!"],
          [[], ""]
        ]) {
          ctx.upstreamRequests.length = 0;
          const result = await ctx.publicRequest("/v1/chat/completions", {
            method: "POST",
            json: {
              model: "fidelity-responses",
              stream,
              tools: [lookupTool],
              messages: toolTurn(content)
            }
          });
          const label = `strict=${strict} stream=${stream} content=${JSON.stringify(content)}`;
          assert.equal(result.status, 200, `${label}: ${result.text}`);
          const [upstream] = upstreamCalls("fidelity-responses-deployment");
          assert.ok(upstream.url.endsWith("/responses"), upstream.url);
          const calls = upstream.body.input.filter((item) => item.type === "function_call");
          const outputs = upstream.body.input.filter((item) => item.type === "function_call_output");
          assert.deepEqual(calls.map((item) => item.call_id), ["call_1"], label);
          assert.deepEqual(outputs, [{ type: "function_call_output", call_id: "call_1", output: expected }], label);
          const text = stream
            ? parseSse(result.text).map((chunk) => chunk.choices?.[0]?.delta?.content || "").join("")
            : result.json.choices[0].message.content;
          assert.equal(text, "ok", label);
        }
      }
    }
  });
});

test("Chat string tool results and non-text tool arrays keep their existing Responses boundaries", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim, upstreamCalls }) => {
    setUpstream(responsesCompleted);
    const stringResult = await ctx.publicRequest("/v1/chat/completions", {
      method: "POST",
      json: { model: "fidelity-responses", tools: [lookupTool], messages: toolTurn("sunny") }
    });
    assert.equal(stringResult.status, 200, stringResult.text);
    assert.deepEqual(
      upstreamCalls("fidelity-responses-deployment")[0].body.input.filter((item) => item.type === "function_call_output"),
      [{ type: "function_call_output", call_id: "call_1", output: "sunny" }]
    );

    await setProtocolShim({ rejectLossyRequests: true });
    for (const content of [
      [{ type: "image_url", image_url: { url: "https://example.test/a.png" } }],
      [{ type: "output_text", text: "annotated", annotations: [{ type: "citation", url: "https://example.test/source" }] }]
    ]) {
      ctx.upstreamRequests.length = 0;
      const result = await ctx.publicRequest("/v1/chat/completions", {
        method: "POST",
        json: { model: "fidelity-responses", tools: [lookupTool], messages: toolTurn(content) }
      });
      assert.equal(result.status, 400, result.text);
      assert.equal(upstreamCalls("fidelity-responses-deployment").length, 0, "proxy preflight rejection must not reach the upstream");
    }
  });
});

test("Chat content_filter JSON maps to an incomplete Responses result and other reasons are unchanged", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim }) => {
    for (const rejectLossyResponses of [false, true]) {
      await setProtocolShim({ rejectLossyResponses });
      for (const [finishReason, status, incompleteDetails] of [
        ["content_filter", "incomplete", { reason: "content_filter" }],
        ["length", "incomplete", { reason: "max_output_tokens" }],
        ["stop", "completed", null]
      ]) {
        setUpstream(() => chatCompletion(finishReason));
        const result = await ctx.publicRequest("/v1/responses", {
          method: "POST",
          json: { model: "fidelity-chat", input: "hello" }
        });
        const label = `${finishReason} rejectLossyResponses=${rejectLossyResponses}`;
        assert.equal(result.status, 200, `${label}: ${result.text}`);
        assert.equal(result.json.status, status, label);
        assert.deepEqual(result.json.incomplete_details, incompleteDetails, label);
        assert.equal(result.json.output_text, "partial", label);
      }
    }
  });
});

test("Chat content_filter stream terminates the Responses stream as response.incomplete exactly once", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim }) => {
    for (const rejectLossyResponses of [false, true]) {
      await setProtocolShim({ rejectLossyResponses });
      for (const [finishReason, terminal, incompleteDetails] of [
        ["content_filter", "response.incomplete", { reason: "content_filter" }],
        ["length", "response.incomplete", { reason: "max_output_tokens" }],
        ["stop", "response.completed", null]
      ]) {
        setUpstream(() => chatCompletion(finishReason));
        const result = await ctx.publicRequest("/v1/responses", {
          method: "POST",
          json: { model: "fidelity-chat", input: "hello", stream: true }
        });
        const label = `${finishReason} rejectLossyResponses=${rejectLossyResponses}`;
        assert.equal(result.status, 200, `${label}: ${result.text}`);
        const terminals = parseSse(result.text).filter((event) => /^response\.(completed|incomplete)$/.test(event.type));
        assert.deepEqual(terminals.map((event) => event.type), [terminal], label);
        assert.deepEqual(terminals[0].response.incomplete_details, incompleteDetails, label);
        assert.equal((result.text.match(/data: \[DONE\]/g) || []).length, 1, label);
      }
    }
  });
});

test("Chat content_filter is not representable for Messages clients and stays a strict-mode rejection", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim }) => {
    setUpstream(() => chatCompletion("content_filter"));
    await setProtocolShim({ rejectLossyResponses: true });
    const result = await ctx.publicRequest("/v1/messages", {
      method: "POST",
      json: { model: "fidelity-chat", max_tokens: 64, messages: [{ role: "user", content: "hello" }] }
    });
    assert.equal(result.status, 502, result.text);
    assert.equal(result.json?.error?.code, "UnsupportedProtocolShimResponse");
    assert.equal(result.json?.error?.param, "choices[0].finish_reason");
    const stats = await ctx.adminRequest("/admin/api/stats");
    assert.equal(stats.json?.totals?.totalTokens, 5);
    assert.equal(stats.json?.perModel?.["fidelity-chat"]?.totalTokens, 5);
    assert.equal(stats.json?.totals?.errors, 1);
  });
});

function messagesCompleted() {
  const model = "fidelity-messages-deployment";
  const json = {
    id: "msg_fidelity",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 3, output_tokens: 2 }
  };
  return {
    json,
    events: [
      { type: "message_start", message: { ...json, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
      { type: "message_stop" }
    ]
  };
}

function completedFor({ protocol }) {
  if (protocol === "messages") return messagesCompleted();
  if (protocol === "responses") return responsesCompleted();
  return chatCompletion("stop");
}

async function capture(ctx, upstreamCalls, path, json, upstreamModel) {
  ctx.upstreamRequests.length = 0;
  const result = await ctx.publicRequest(path, { method: "POST", json });
  return { result, upstream: upstreamCalls(upstreamModel).at(-1) };
}

test("Chat and Responses stop controls reach Messages as a stop_sequences array", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, upstreamCalls }) => {
    setUpstream(completedFor);
    for (const stream of [false, true]) {
      for (const [stop, expected] of [["END", ["END"]], [["A", "B"], ["A", "B"]]]) {
        const label = `chat stream=${stream} stop=${JSON.stringify(stop)}`;
        const { result, upstream } = await capture(ctx, upstreamCalls, "/v1/chat/completions", {
          model: "fidelity-messages", stream, max_tokens: 16, stop, messages: [{ role: "user", content: "hi" }]
        }, "fidelity-messages-deployment");
        assert.equal(result.status, 200, `${label}: ${result.text}`);
        assert.ok(upstream.url.endsWith("/messages"), upstream.url);
        assert.deepEqual(upstream.body.stop_sequences, expected, label);
        assert.equal(upstream.body.stop, undefined, label);
      }
    }
    const responses = await capture(ctx, upstreamCalls, "/v1/responses", {
      model: "fidelity-messages", input: "hi", max_output_tokens: 16, stop: "END"
    }, "fidelity-messages-deployment");
    assert.equal(responses.result.status, 200, responses.result.text);
    assert.deepEqual(responses.upstream.body.stop_sequences, ["END"]);
    assert.equal(responses.upstream.body.stop, undefined);
  });
});

test("Messages stop_sequences keep their existing array mapping to Responses and Chat upstreams", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, upstreamCalls }) => {
    setUpstream(completedFor);
    const toResponses = await capture(ctx, upstreamCalls, "/v1/messages", {
      model: "fidelity-responses", max_tokens: 16, stop_sequences: ["E"], messages: [{ role: "user", content: "hi" }]
    }, "fidelity-responses-deployment");
    assert.equal(toResponses.result.status, 200, toResponses.result.text);
    assert.deepEqual(toResponses.upstream.body.stop, ["E"]);
    const toChat = await capture(ctx, upstreamCalls, "/v1/messages", {
      model: "fidelity-chat", max_tokens: 16, stop_sequences: ["E"], messages: [{ role: "user", content: "hi" }]
    }, "fidelity-chat-deployment");
    assert.equal(toChat.result.status, 200, toChat.result.text);
    assert.deepEqual(toChat.upstream.body.stop, ["E"]);
  });
});

const parallelCases = [
  { name: "omitted tool_choice", toolChoice: undefined, expected: { type: "auto", disable_parallel_tool_use: true } },
  { name: "required", toolChoice: "required", expected: { type: "any", disable_parallel_tool_use: true } },
  { name: "none", toolChoice: "none", expected: { type: "none" } }
];

for (const client of ["chat", "responses"]) {
  test(`${client} parallel_tool_calls=false maps to Messages disable_parallel_tool_use without leaking the field`, async () => {
    await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim, upstreamCalls }) => {
      setUpstream(completedFor);
      const path = client === "chat" ? "/v1/chat/completions" : "/v1/responses";
      const tools = client === "chat"
        ? [lookupTool]
        : [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }];
      const base = client === "chat"
        ? { model: "fidelity-messages", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }
        : { model: "fidelity-messages", max_output_tokens: 16, input: "hi" };
      const named = client === "chat"
        ? { type: "function", function: { name: "lookup" } }
        : { type: "function", name: "lookup" };
      const cases = [
        ...parallelCases,
        { name: "named function", toolChoice: named, expected: { type: "tool", name: "lookup", disable_parallel_tool_use: true } }
      ];
      for (const strict of [false, true]) {
        await setProtocolShim({ rejectLossyRequests: strict });
        for (const item of cases) {
          const label = `${client} strict=${strict} ${item.name}`;
          const { result, upstream } = await capture(ctx, upstreamCalls, path, {
            ...base, tools, parallel_tool_calls: false,
            ...(item.toolChoice === undefined ? {} : { tool_choice: item.toolChoice })
          }, "fidelity-messages-deployment");
          assert.equal(result.status, 200, `${label}: ${result.text}`);
          assert.deepEqual(upstream.body.tool_choice, item.expected, label);
          assert.equal("parallel_tool_calls" in upstream.body, false, label);
        }
      }
    });
  });

  test(`${client} parallel_tool_calls counterexamples add no Messages tool_choice`, async () => {
    await withFidelityContext(async ({ ctx, setUpstream, upstreamCalls }) => {
      setUpstream(completedFor);
      const path = client === "chat" ? "/v1/chat/completions" : "/v1/responses";
      const tools = client === "chat"
        ? [lookupTool]
        : [{ type: "function", name: "lookup", parameters: { type: "object", properties: {} } }];
      const base = client === "chat"
        ? { model: "fidelity-messages", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }
        : { model: "fidelity-messages", max_output_tokens: 16, input: "hi" };
      for (const [label, extra] of [
        ["parallel allowed", { tools, parallel_tool_calls: true }],
        ["parallel unset", { tools }],
        ["no tools", { parallel_tool_calls: false }]
      ]) {
        const { result, upstream } = await capture(ctx, upstreamCalls, path, { ...base, ...extra }, "fidelity-messages-deployment");
        assert.equal(result.status, 200, `${label}: ${result.text}`);
        assert.equal("tool_choice" in upstream.body, false, label);
        assert.equal("parallel_tool_calls" in upstream.body, false, label);
      }
    });
  });
}

test("Chat and Messages function tools default to strict=false on the Responses upstream", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, upstreamCalls }) => {
    setUpstream(completedFor);
    const schema = { type: "object", properties: { city: { type: "string" } } };
    const chat = await capture(ctx, upstreamCalls, "/v1/chat/completions", {
      model: "fidelity-responses",
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { type: "function", function: { name: "implicit", parameters: schema } },
        { type: "function", function: { name: "explicit_null", parameters: schema, strict: null } },
        { type: "function", function: { name: "explicit_true", parameters: schema, strict: true } },
        { type: "function", function: { name: "explicit_false", parameters: schema, strict: false } }
      ]
    }, "fidelity-responses-deployment");
    assert.equal(chat.result.status, 200, chat.result.text);
    assert.deepEqual(chat.upstream.body.tools.map((tool) => [tool.name, tool.strict]), [
      ["implicit", false], ["explicit_null", false], ["explicit_true", true], ["explicit_false", false]
    ]);

    const messages = await capture(ctx, upstreamCalls, "/v1/messages", {
      model: "fidelity-responses",
      max_tokens: 16,
      messages: [{ role: "user", content: "hi" }],
      tools: [
        { name: "implicit", input_schema: schema },
        { name: "explicit_null", input_schema: schema, strict: null },
        { name: "explicit_true", input_schema: schema, strict: true },
        { name: "explicit_false", input_schema: schema, strict: false }
      ]
    }, "fidelity-responses-deployment");
    assert.equal(messages.result.status, 200, messages.result.text);
    assert.deepEqual(messages.upstream.body.tools.map((tool) => [tool.name, tool.strict]), [
      ["implicit", false], ["explicit_null", false], ["explicit_true", true], ["explicit_false", false]
    ]);

    const native = await capture(ctx, upstreamCalls, "/v1/responses", {
      model: "fidelity-responses",
      input: "hi",
      tools: [{ type: "function", name: "native", parameters: schema }]
    }, "fidelity-responses-deployment");
    assert.equal(native.result.status, 200, native.result.text);
    assert.equal("strict" in native.upstream.body.tools[0], false, "native Responses tools must stay untouched");
  });
});

test("Chat and Messages invalid tool strict values reach Responses unchanged and preserve upstream errors", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim, upstreamCalls }) => {
    const error = {
      type: "invalid_request_error",
      code: "invalid_strict",
      message: "strict must be a boolean",
      param: "tools[0].strict"
    };
    setUpstream(({ body, protocol }) => typeof body.tools[0].strict === "boolean"
      ? completedFor({ protocol })
      : { status: 400, json: { error } });
    for (const rejectLossyRequests of [false, true]) {
      await setProtocolShim({ rejectLossyRequests });
      for (const client of ["chat", "chat-flat", "messages"]) {
        for (const stream of [false, true]) {
          for (const strict of ["true", 1, {}, []]) {
            const schema = { type: "object", properties: {} };
            const fn = { name: "lookup", parameters: schema, strict };
            const tool = client === "messages"
              ? { name: "lookup", input_schema: schema, strict }
              : client === "chat-flat" ? { type: "function", ...fn } : { type: "function", function: fn };
            const path = client === "messages" ? "/v1/messages" : "/v1/chat/completions";
            const { result, upstream } = await capture(ctx, upstreamCalls, path, {
              model: "fidelity-responses", stream, max_tokens: 16,
              messages: [{ role: "user", content: "hi" }], tools: [tool]
            }, "fidelity-responses-deployment");
            const label = `${client} stream=${stream} rejectLossyRequests=${rejectLossyRequests} strict=${JSON.stringify(strict)}`;
            assert.ok(upstream?.url.endsWith("/responses"), label);
            assert.deepEqual(upstream.body.tools[0].strict, strict, label);
            assert.equal(result.status, 400, `${label}: ${result.text}`);
            assert.equal(result.json.error.message, error.message, label);
          }
        }
      }
    }
  });
});

test("Chat top_p reaches the Responses upstream while unsupported stop stays a Chat-to-Responses boundary", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim, upstreamCalls }) => {
    setUpstream(completedFor);
    for (const strict of [false, true]) {
      await setProtocolShim({ rejectLossyRequests: strict });
      for (const stream of [false, true]) {
        const label = `strict=${strict} stream=${stream}`;
        const { result, upstream } = await capture(ctx, upstreamCalls, "/v1/chat/completions", {
          model: "fidelity-responses", stream, top_p: 0.5, temperature: 0.2, messages: [{ role: "user", content: "hi" }]
        }, "fidelity-responses-deployment");
        assert.equal(result.status, 200, `${label}: ${result.text}`);
        assert.ok(upstream.url.endsWith("/responses"), upstream.url);
        assert.equal(upstream.body.top_p, 0.5, label);
        assert.equal(upstream.body.temperature, 0.2, label);
      }
    }

    const lossy = await capture(ctx, upstreamCalls, "/v1/chat/completions", {
      model: "fidelity-responses", stop: "END", messages: [{ role: "user", content: "hi" }]
    }, "fidelity-responses-deployment");
    assert.equal(lossy.result.status, 400, lossy.result.text);
    assert.equal(lossy.upstream, undefined, "proxy preflight rejection must not reach the upstream");

    await setProtocolShim({ rejectLossyRequests: false });
    const bestEffort = await capture(ctx, upstreamCalls, "/v1/chat/completions", {
      model: "fidelity-responses", stop: "END", top_p: 0.5, messages: [{ role: "user", content: "hi" }]
    }, "fidelity-responses-deployment");
    assert.equal(bestEffort.result.status, 200, bestEffort.result.text);
    assert.equal(bestEffort.upstream.body.top_p, 0.5);
    assert.equal("stop" in bestEffort.upstream.body, false);
  });
});

test("JSON shims never turn missing source results into completed messages, even in best-effort mode", async t => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim, upstreamCalls }) => {
    for (const rejectLossyResponses of [false, true]) {
      await setProtocolShim({ rejectLossyResponses });
      for (const [source, path, invalid, param] of [
        ["chat", "responses", { choices: [] }, "choices"],
        ["chat", "responses", { choices: [{ finish_reason: "stop" }] }, "choices[0].message"],
        ["chat", "responses", { choices: [{ message: { content: "partial" }, finish_reason: null }] }, "choices[0].finish_reason"],
        ["messages", "chat/completions", {}, "content"],
        ["messages", "chat/completions", { content: [], stop_reason: null }, "stop_reason"],
        ["responses", "chat/completions", null, "output"]
      ]) await t.test(`${source} -> ${path}: ${param}, strict=${rejectLossyResponses}`, async () => {
        setUpstream(() => ({ json: invalid }));
        const { result, upstream } = await capture(ctx, upstreamCalls, `/v1/${path}`, {
          model: `fidelity-${source}`, ...(path === "responses" ? { input: "hi" } : { messages: [{ role: "user", content: "hi" }] })
        }, `fidelity-${source}-deployment`);
        assert.ok(upstream.url.endsWith(`/${BACKENDS[source]}`));
        assert.equal(result.status, 502, result.text);
        assert.equal(result.json.error.code, "UnsupportedProtocolShimResponse");
        assert.equal(result.json.error.param, param);
      });
    }
  });
});

test("Responses-to-Chat JSON rejects a body without a Responses output list instead of fabricating success", async () => {
  await withFidelityContext(async ({ ctx, setUpstream, setProtocolShim }) => {
    for (const rejectLossyResponses of [false, true]) {
      await setProtocolShim({ rejectLossyResponses });
      const label = `rejectLossyResponses=${rejectLossyResponses}`;
      setUpstream(() => ({ json: {
        id: "chatcmpl-wrong-protocol",
        object: "chat.completion",
        model: "fidelity-responses-deployment",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "real text" } }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 }
      } }));
      const wrong = await ctx.publicRequest("/v1/chat/completions", {
        method: "POST",
        json: { model: "fidelity-responses", messages: [{ role: "user", content: "hello" }] }
      });
      assert.equal(wrong.status, 502, `${label}: ${wrong.text}`);
      assert.equal(wrong.json?.error?.code, "UnsupportedProtocolShimResponse", label);
      assert.equal(wrong.json?.error?.param, "output", label);

      setUpstream(() => ({ json: {
        id: "resp_empty",
        object: "response",
        status: "completed",
        model: "fidelity-responses-deployment",
        output: [],
        usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3 }
      } }));
      const empty = await ctx.publicRequest("/v1/chat/completions", {
        method: "POST",
        json: { model: "fidelity-responses", messages: [{ role: "user", content: "hello" }] }
      });
      assert.equal(empty.status, 200, `${label}: ${empty.text}`);
      assert.equal(empty.json.choices[0].finish_reason, "stop", label);
      assert.equal(empty.json.choices[0].message.content, "", label);
    }
  });
});
