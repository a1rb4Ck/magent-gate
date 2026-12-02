"""magent-gate as a LangChain v1 middleware for Python agents.

The gate itself runs in `mgate gateway` (TypeScript). This middleware sends the agent's messages and the tool call to
its `/gate/decide` route before each tool runs, and runs the tool only when the gate allows it, or when `ask` approves
a held call. Standard library only, besides LangChain.

    from langchain.agents import create_agent
    from magent_gate import MagentGate
    agent = create_agent(model, tools, middleware=[MagentGate("http://127.0.0.1:8787/v1")])

The other way needs no code: point the model's base URL at the gateway (see README.md).
"""

from __future__ import annotations

import json
import urllib.request
from typing import Any, Awaitable, Callable

from langchain.agents.middleware import AgentMiddleware
from langchain_core.messages import ToolMessage

ROLE = {"human": "user", "ai": "assistant", "tool": "tool", "system": "system"}


def _text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(p.get("text", "") for p in content if isinstance(p, dict) and p.get("type") == "text")
    return ""


def to_chat(messages: list[Any]) -> list[dict[str, Any]]:
    """LangChain messages in the chat-completions shape the gate replays."""
    out = []
    for m in messages:
        role = ROLE.get(getattr(m, "type", ""), "other")
        if role == "assistant" and getattr(m, "tool_calls", None):
            calls = [{"id": c.get("id"), "type": "function", "function": {"name": c["name"], "arguments": c["args"]}} for c in m.tool_calls]
            out.append({"role": role, "content": _text(m.content), "tool_calls": calls})
        elif role == "tool":
            out.append({"role": role, "content": _text(m.content), "tool_call_id": m.tool_call_id})
        else:
            out.append({"role": role, "content": _text(m.content)})
    return out


class MagentGate(AgentMiddleware):
    """Holds a tool call the gate does not allow. `ask(decision, tool_call)` may approve a held (not a denied) call."""

    def __init__(self, url: str = "http://127.0.0.1:8787/v1", ask: Callable[[dict, dict], bool] | None = None, timeout: float = 10.0):
        super().__init__()
        self.url = url.rstrip("/") + "/gate/decide"
        self.ask = ask
        self.timeout = timeout

    def _decide(self, request: Any) -> dict:
        call = request.tool_call
        body = {"messages": to_chat(request.state["messages"]), "tool_calls": [{"id": call.get("id"), "type": "function", "function": {"name": call["name"], "arguments": call["args"]}}]}
        if request.tool is not None and request.tool.description:
            body["tools"] = [{"name": call["name"], "description": request.tool.description}]
        req = urllib.request.Request(self.url, data=json.dumps(body).encode(), headers={"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return json.load(r)["decisions"][0]

    def _blocked(self, request: Any, d: dict) -> ToolMessage | None:
        if d["action"] == "allow" or (d["action"] == "confirm" and self.ask and self.ask(d, request.tool_call)):
            return None
        verb = "Blocked" if d["action"] == "deny" else "Held"
        return ToolMessage(content=f"{verb} by magent-gate: {d['reason']}. The call was not run. Tell the user, who can confirm it.", tool_call_id=request.tool_call["id"], status="error")

    def wrap_tool_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        return self._blocked(request, self._decide(request)) or handler(request)

    async def awrap_tool_call(self, request: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
        # The decide call is local and fast; a blocking request keeps this file dependency-free.
        return self._blocked(request, self._decide(request)) or await handler(request)
