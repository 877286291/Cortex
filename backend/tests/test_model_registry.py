from contextlib import ExitStack
import json
import os
import tempfile
import unittest
from pathlib import Path

from pydantic import ValidationError
from unittest.mock import patch

import httpx
from cryptography.fernet import Fernet
from fastapi import HTTPException

from cortex import config, identity, llm, model_registry as registry, projects


class ModelRegistryTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        stack = ExitStack()
        self.addCleanup(stack.close)
        directory = stack.enter_context(tempfile.TemporaryDirectory())
        stack.enter_context(patch.object(config, "PROJECT_DB", Path(directory) / "projects.db"))
        stack.enter_context(patch.dict(os.environ, CORTEX_CONNECTOR_KEY=Fernet.generate_key().decode()))
        identity.set_identity("a", "Alice", True)
        self.profile = registry.Profile(name="外部", model="provider/model",
                                       endpoint="https://example.org", apiKey="private-test-key")
        self.key = registry.create(self.profile, "a")["id"]

    def test_ownership_and_key(self):
        self.assertNotIn("private-test-key", json.dumps(registry.listing("a")))
        self.assertFalse(registry.available("b", self.key))
        with self.assertRaises(ValueError):
            registry.resolve("b", self.key)
        with self.assertRaises(HTTPException):
            registry.remove(self.key, "b")
        self.profile.apiKey = None
        registry.update(self.key, self.profile, "a")
        self.assertEqual(registry.resolve("a", self.key)[2], "private-test-key")
        self.profile.endpoint = "https://example.com/v1"
        with self.assertRaises(HTTPException):
            registry.update(self.key, self.profile, "a")
        registry.remove(self.key, "a")
        self.assertFalse(registry.available("a", self.key))

    def test_custom_endpoint_required(self):
        for fields in ({}, {"endpoint": ""}, {"endpoint": "  "}):
            with self.assertRaises(ValidationError):
                registry.Profile(name="网关", model="another", **fields)

    def test_project_pin(self):
        p = projects.save("a", "demo", "", settings=projects.AgentSettings(model=self.key))
        llm.set_run_model(projects.apply_settings({}, p["settings"])["model"])
        self.assertEqual(llm.main_model().model_name, "provider/model")
        self.assertEqual(llm.main_model().openai_api_base, "https://example.org/v1")
        with self.assertRaises(HTTPException):
            registry.remove(self.key, "a")

    def test_lan_and_custom_ports(self):
        for base, ip, port in (
            ("http://192.168.0.6:8000", "192.168.0.6", 8000),
            ("https://models.lan:8443", "172.16.1.12", 8443),
            ("http://models.lan", "10.0.0.1", 80),
            ("http://example.org", "8.8.8.8", 80),
            ("http://[fd00::5]:11434", "fd00::5", 11434),
        ):
            url = registry.address(base)
            self.assertEqual(url, base + "/v1")
            request = httpx.Request("POST", url + "/chat/completions")
            with patch("socket.getaddrinfo", return_value=[(0, 0, 0, "", (ip, port))]) as dns:
                registry.pin_destination(request)
                self.assertEqual(dns.call_args.args[1], port)
            self.assertEqual(request.url.host, ip)
            self.assertEqual(request.url.port, httpx.URL(base).port)

    def test_blocked_destination(self):
        for raw in ("file:///tmp", "http://169.254.169.254", "https://127.0.0.1", "https://[::1]", "https://key@example.org"):
            with self.assertRaises(HTTPException):
                registry.address(raw)
        with patch("socket.getaddrinfo", return_value=[(0, 0, 0, "", ("169.254.169.254", 443))]):
            with self.assertRaises(ValueError):
                registry.pin_destination(httpx.Request("POST", "https://example.org/v1"))

    async def test_chat_request(self):
        identity.set_identity("a", "Alice", True)
        llm.set_run_model(self.key)
        llm.set_run_thinking(True, "low")
        model = llm.main_model()
        async def respond(request):
            self.assertEqual(request.url.path, "/v1/chat/completions")
            self.assertEqual(request.url.host, "8.8.8.8")
            self.assertEqual(request.headers["host"], "example.org")
            self.assertEqual(request.extensions["sni_hostname"], "example.org")
            self.assertEqual(request.headers["authorization"], "Bearer private-test-key")
            body = json.loads(request.content)
            self.assertEqual(body["model"], "provider/model")
            self.assertNotIn("chat_template_kwargs", body)
            self.assertEqual(body["reasoning_effort"], "low")
            return httpx.Response(200, json={"choices": [{"index": 0, "finish_reason": "stop",
                "message": {"role": "assistant", "content": "ok"}}]})
        with patch("socket.getaddrinfo", return_value=[(0, 0, 0, "", ("8.8.8.8", 443))]), patch.object(
                model.http_async_client, "_transport", httpx.MockTransport(respond)):
            self.assertEqual((await model.ainvoke("hello")).content, "ok")
        llm.set_run_model(None)
        self.assertEqual(llm.main_model().model_name, config.DEFAULT_MODEL)

    def test_catalogue_options(self):
        self.assertEqual(registry.metadata({"max_input_tokens": 1048576, "max_output_tokens": 8192}),
                         {"contextWindow": 1048576})
        self.assertEqual(registry.metadata({"context_length": "32768", "input_modalities": ["text","image"],
                                            "capabilities": {"tool_calling": False}, "default_reasoning_effort": "high"}),
                         {"contextWindow": 32768, "images": True, "tools": False, "thinking": "high"})

    async def test_options_in_chat(self):
        from cortex.agents import coordinator, context_compression
        from PIL import Image
        from langchain_core.messages import AIMessageChunk
        from langchain_core.outputs import ChatGenerationChunk

        identity.set_identity("a", "Alice", True)
        requests = []
        async def stream(model, messages, **kwargs):
            requests.append(model._get_request_payload(messages, **kwargs))
            yield ChatGenerationChunk(message=AIMessageChunk(content="ok"))
        with patch.object(config, "WORKSPACE_BASE", config.PROJECT_DB.parent), patch.object(
                coordinator, "fire_auto_remember", lambda *_: None), patch.object(
                llm.ChatOpenAI, "_astream", stream), patch.object(config, "COMPACT_AT", 0):
            folder = config.WORKSPACE_BASE / "a"
            folder.mkdir()
            Image.new("RGB", (2,2)).save(folder / "test.png")
            for images, tools in [(True, False), (False, True)]:
                self.profile.options = registry.Options(contextWindow=32768, tools=tools, images=images, thinkingModes=["provider", "high"])
                registry.update(self.key, self.profile, "a")
                registry.set_thinking(self.key, "high", "a")
                self.assertEqual(registry.listing("a")["profiles"][0]["options"]["thinking"], "high")
                payload = {"model": self.key, "messages": [{"role":"user","content":"描述 @test.png"}],
                           "thinkingEffort":"auto", "enableThinking":True}
                requests.clear()
                events = [ev async for ev in coordinator.run("test", "run", payload)]
                self.assertTrue(requests, str(events[-1])[:200])
                self.assertEqual(await context_compression.compaction_threshold(), 26214)
                self.assertEqual("tools" in requests[0], tools)
                self.assertEqual("image_url" in str(requests[0]["messages"]), images)
                self.assertEqual(requests[0].get("reasoning_effort"), "high")
                self.assertNotIn("base64,", str(events))

    def test_configured_efforts_only(self):
        self.assertEqual(registry.Options(thinking="low").thinkingModes, ["low"])
        for modes in ([], ["high"], ["low", "low"]):
            with self.assertRaises(ValidationError):
                registry.Options(thinking="low", thinkingModes=modes)
        self.profile.options = registry.Options(thinking="low", thinkingModes=["low", "medium"])
        registry.update(self.key, self.profile, "a")
        with self.assertRaises(HTTPException):
            registry.set_thinking(self.key, "high", "a")
        registry.set_thinking(self.key, "medium", "a")
        options = registry.resolve("a", self.key)[3]
        self.assertEqual(options.thinkingModes, ["low", "medium"])
        self.assertEqual(options.thinking, "medium")
