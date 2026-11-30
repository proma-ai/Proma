"""AnySearch Skill 的协议、匿名安全和并行失败边界测试。"""

from __future__ import annotations

import importlib.util
import io
import json
import os
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.error import HTTPError, URLError


SCRIPT = Path(__file__).resolve().parents[2] / "default-skills" / "anysearch" / "scripts" / "anysearch.py"
spec = importlib.util.spec_from_file_location("proma_anysearch", SCRIPT)
assert spec and spec.loader
client = importlib.util.module_from_spec(spec)
spec.loader.exec_module(client)


class FakeResponse:
    def __init__(self, value: object = None, *, raw: bytes | None = None):
        self.content = json.dumps(value).encode("utf-8") if raw is None else raw

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def read(self, _limit: int) -> bytes:
        return self.content


class AnySearchSkillBehavior(unittest.TestCase):
    def setUp(self):
        # 所有用例只使用模拟请求，不读取操作者的真实凭据。
        environment = patch.dict(os.environ, {}, clear=True)
        environment.start()
        self.addCleanup(environment.stop)
        for target in ("socket.create_connection", "socket.getaddrinfo"):
            network = patch(target, side_effect=AssertionError("确定性测试禁止网络调用"))
            network.start()
            self.addCleanup(network.stop)

    def test_given_no_key_when_searching_then_anonymous_request_maps_query_and_count(self):
        observed = []

        def opener(request, timeout):
            observed.append((request, timeout))
            return FakeResponse({"code": 0, "data": {"results": []}})

        with patch.dict(os.environ, {}, clear=True):
            response = client.request_api("POST", "/v1/search", client.validate_search({"query": "  Proma  ", "max_results": 2}), opener=opener)

        self.assertEqual(response["data"]["results"], [])
        request, timeout = observed[0]
        self.assertEqual(request.full_url, "https://api.anysearch.com/v1/search")
        self.assertEqual(json.loads(request.data), {"query": "Proma", "max_results": 2})
        self.assertNotIn("Authorization", request.headers)
        self.assertEqual(request.get_header("X-anysearch-client"), client.CLIENT_ID)
        self.assertEqual(timeout, client.TIMEOUT_SECONDS)

    def test_given_configured_key_when_searching_then_bearer_is_sent_only_in_header(self):
        observed = []

        def opener(request, timeout):
            observed.append(request)
            return FakeResponse({"code": 0, "data": {"results": []}})

        with patch.dict(os.environ, {"ANYSEARCH_API_KEY": " secret-token "}, clear=True):
            client.request_api("POST", "/v1/search", {"query": "public search"}, opener=opener)

        request = observed[0]
        self.assertEqual(request.get_header("Authorization"), "Bearer secret-token")
        self.assertNotIn("secret-token", request.full_url)
        self.assertNotIn(b"secret-token", request.data)

    def test_given_http_success_with_business_failure_then_it_is_not_empty_results(self):
        def opener(request, timeout):
            return FakeResponse({"code": 42901, "message": "query echoed: private", "data": {"results": []}})

        with self.assertRaisesRegex(client.AnySearchError, "42901") as raised:
            client.request_api("POST", "/v1/search", {"query": "private"}, opener=opener)
        self.assertNotIn("private", str(raised.exception))

    def test_given_http_401_or_429_then_status_is_reported_without_remote_body(self):
        for status in (401, 429):
            with self.subTest(status=status):
                failure = HTTPError("https://api.anysearch.com/v1/search", status, "untrusted-query-echo", {}, io.BytesIO(b"untrusted-query-echo"))
                self.addCleanup(failure.close)

                def opener(request, timeout):
                    raise failure

                with self.assertRaises(client.AnySearchError) as raised:
                    client.request_api("POST", "/v1/search", {"query": "untrusted-query-echo"}, opener=opener)
                self.assertEqual(str(raised.exception), f"AnySearch 返回 HTTP {status}")

    def test_given_timeout_or_transport_failure_then_it_is_not_a_search_result(self):
        failures = (TimeoutError("untrusted-query-echo"), URLError(TimeoutError("untrusted-query-echo")), URLError("untrusted-query-echo"), OSError("untrusted-query-echo"))
        for failure in failures:
            with self.subTest(failure=type(failure).__name__):
                def opener(request, timeout):
                    raise failure

                with self.assertRaises(client.AnySearchError) as raised:
                    client.request_api("POST", "/v1/search", {"query": "untrusted-query-echo"}, opener=opener)
                self.assertEqual(str(raised.exception), "AnySearch 网络请求失败或超时")

    def test_given_non_json_or_invalid_utf8_then_response_is_rejected_without_echo(self):
        for raw in (b"<html>untrusted-query-echo</html>", b"\xffuntrusted-query-echo"):
            with self.subTest(raw_format="html" if raw.startswith(b"<") else "invalid-utf8"):
                def opener(request, timeout):
                    return FakeResponse(raw=raw)

                with self.assertRaises(client.AnySearchError) as raised:
                    client.request_api("POST", "/v1/search", {"query": "public"}, opener=opener)
                self.assertEqual(str(raised.exception), "AnySearch 返回无效 JSON")

    def test_given_oversized_response_then_it_is_rejected_before_json_parsing(self):
        def opener(request, timeout):
            return FakeResponse(raw=b"x" * (client.MAX_RESPONSE_BYTES + 1))

        with self.assertRaisesRegex(client.AnySearchError, "响应超过大小限制"):
            client.request_api("POST", "/v1/search", {"query": "public"}, opener=opener)

    def test_given_invalid_envelope_or_missing_data_then_it_is_not_empty_results(self):
        for value in ([], None, {"code": 0}, {"code": 0, "data": []}, {"code": 0, "data": {}}):
            with self.subTest(value=value):
                def opener(request, timeout):
                    return FakeResponse(value)

                with self.assertRaises(client.AnySearchError):
                    client.request_api("POST", "/v1/search", {"query": "public"}, opener=opener)

    def test_given_invalid_extract_content_then_it_is_rejected(self):
        for data in ({}, {"content": []}, {"content": None}):
            with self.subTest(data=data):
                def opener(request, timeout):
                    return FakeResponse({"code": 0, "data": data})

                with self.assertRaisesRegex(client.AnySearchError, "网页正文格式无效"):
                    client.request_api("POST", "/v1/extract", {"url": "https://example.com/"}, opener=opener)

    def test_given_request_failure_when_using_cli_then_exit_and_json_indicate_failure(self):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.object(client, "search", side_effect=client.AnySearchError("AnySearch 返回 HTTP 401")), redirect_stdout(stdout), redirect_stderr(stderr):
            status = client.main(["search", "public"])

        self.assertEqual(status, 1)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(json.loads(stderr.getvalue()), {"ok": False, "error": "AnySearch 返回 HTTP 401"})

    def test_given_malformed_success_then_it_is_not_presented_as_empty_search(self):
        def opener(request, timeout):
            return FakeResponse({"code": 0, "data": {"results": "not-a-list"}})

        with self.assertRaisesRegex(client.AnySearchError, "格式无效"):
            client.request_api("POST", "/v1/search", {"query": "public"}, opener=opener)

        def untrusted_code_opener(request, timeout):
            return FakeResponse({"code": "private-query-echo", "data": {"results": []}})

        with self.assertRaises(client.AnySearchError) as raised:
            client.request_api("POST", "/v1/search", {"query": "private"}, opener=untrusted_code_opener)
        self.assertNotIn("private", str(raised.exception))

    def test_given_vertical_search_when_validating_then_tag_and_params_are_preserved(self):
        value = client.validate_search({"query": "AAPL", "tag": "finance.quote", "params": {"type": "stock", "symbol": "AAPL", "cn_code": ""}, "max_results": 1})
        self.assertEqual(value["tag"], "finance.quote")
        self.assertEqual(value["params"]["cn_code"], "")
        with self.assertRaises(client.AnySearchError):
            client.validate_search({"query": "AAPL", "params": {"symbol": "AAPL"}})

    def test_given_non_string_zone_when_running_batch_then_cli_returns_json_error(self):
        for zone in ([], {}, 1, False):
            with self.subTest(zone=zone), redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()) as err:
                status = client.main(["batch", json.dumps([{"query": "Proma", "zone": zone}])])
                self.assertEqual(status, 1)
                self.assertEqual(out.getvalue(), "")
                self.assertEqual(json.loads(err.getvalue()), {"ok": False, "error": "zone 仅支持 cn 或 intl"})

    def test_given_supported_zone_when_validating_then_zone_is_preserved(self):
        for zone in ("cn", "intl"):
            with self.subTest(zone=zone):
                self.assertEqual(client.validate_search({"query": "Proma", "zone": zone})["zone"], zone)

    def test_given_parallel_queries_when_one_fails_then_other_result_and_order_survive(self):
        def requester(method, path, payload):
            if payload["query"] == "bad":
                raise client.AnySearchError("rate limited")
            return {"code": 0, "data": {"results": [{"title": payload["query"]}]}}

        result = client.batch_search([{"query": "first"}, {"query": "bad"}, {"query": "last"}], requester=requester)
        self.assertEqual([item["ok"] for item in result], [True, False, True])
        self.assertEqual(result[0]["response"]["data"]["results"][0]["title"], "first")
        self.assertEqual(result[2]["response"]["data"]["results"][0]["title"], "last")

    def test_given_private_or_credentialed_url_then_extract_refuses_it(self):
        for url in ("http://127.0.0.1/admin", "http://127.1/admin", "http://[::1]/", "https://user:pass@example.com/", "file:///etc/passwd", "http://service.local/"):
            with self.subTest(url=url), self.assertRaises(client.AnySearchError):
                client.public_url(url)
        self.assertEqual(client.public_url("https://example.com/page#section"), "https://example.com/page")
        self.assertEqual(client.public_url("https://例子.测试/页面"), "https://例子.测试/页面")

    def test_given_empty_userinfo_when_extracting_then_url_is_rejected(self):
        with self.assertRaises(client.AnySearchError):
            client.public_url("https://@example.com/")

    def test_given_nonfinite_json_then_cli_rejects_before_request_without_echo(self):
        for token in ("NaN", "Infinity", "1e999"):
            with self.subTest(token=token), redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()) as err:
                status = client.main(["search", "test", "--tag", "academic.search", "--params", '{"year_from":'+token+'}'])
                self.assertEqual(status, 1)
                self.assertEqual(out.getvalue(), "")
                self.assertIn("JSON", json.loads(err.getvalue())["error"])

    def test_given_nonfinite_service_json_then_response_is_rejected(self):
        def opener(request, timeout):
            return FakeResponse(raw=b'{"code":0,"data":{"results":[{"reading":NaN}]}}')

        with self.assertRaisesRegex(client.AnySearchError, "无效 JSON"):
            client.request_api("POST", "/v1/search", {"query": "public"}, opener=opener)

    def test_given_invalid_local_key_then_no_request_and_no_raw_key_in_error(self):
        with patch.dict(os.environ, {"ANYSEARCH_API_KEY": "example token"}, clear=True):
            with self.assertRaises(client.AnySearchError) as raised:
                client.request_api("POST", "/v1/search", {"query": "public"}, opener=lambda *_a, **_k: self.fail("unexpected request"))
        self.assertNotIn("example token", str(raised.exception))

    def test_given_official_api_redirect_then_it_is_not_followed(self):
        from urllib.request import Request
        req = Request("https://api.anysearch.com/v1/search", headers={"Authorization": "Bearer test-token"})
        result = client.NoApiRedirect().redirect_request(req, None, 302, "Found", {}, "https://example.com/")
        self.assertIsNone(result)

    def test_given_invalid_cli_option_then_error_is_json_without_argument_echo(self):
        with redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()) as err:
            status = client.main(["extract", "--unexpected-fixture"])
        self.assertEqual(status, 1)
        self.assertEqual(out.getvalue(), "")
        error=json.loads(err.getvalue())
        self.assertEqual(error["ok"], False)
        self.assertNotIn("unexpected-fixture", error["error"])


if __name__ == "__main__":
    unittest.main()
