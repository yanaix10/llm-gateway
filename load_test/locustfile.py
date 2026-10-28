"""Locust load test exercising smart routing, response caching, and SSE streaming.

Run with:
    locust -f load_test/locustfile.py --host http://localhost:8000
Or headless:
    locust -f load_test/locustfile.py --host http://localhost:8000 --headless -u 10 -r 5 -t 15s
"""
import random
from locust import HttpUser, between, task


class GatewayUser(HttpUser):
    wait_time = between(0.05, 0.25)

    @task(4)
    def cached_or_easy_completion(self):
        prompt = random.choice([
            "Say hi in five words.",
            "Give me one word: yes or no.",
            f"Quick probe #{random.randint(1, 5)}",
        ])
        self.client.post(
            "/v1/chat/completions",
            headers={"Authorization": "Bearer sk-team-a-demo"},
            json={
                "model": "auto",
                "messages": [{"role": "user", "content": prompt}],
            },
            name="/v1/chat/completions [easy/cache]",
        )

    @task(2)
    def hard_completion(self):
        self.client.post(
            "/v1/chat/completions",
            headers={"Authorization": "Bearer sk-team-a-demo"},
            json={
                "model": "auto",
                "messages": [
                    {
                        "role": "user",
                        "content": (
                            "Explain circuit breaker state transitions across stateless gateway replicas:\n"
                            "```python\nbreaker.allow_request()\n```"
                        ),
                    }
                ],
            },
            name="/v1/chat/completions [hard]",
        )

    @task(1)
    def streamed_completion(self):
        with self.client.post(
            "/v1/chat/completions",
            headers={"Authorization": "Bearer sk-team-a-demo"},
            json={
                "model": "auto",
                "stream": True,
                "messages": [{"role": "user", "content": "Stream a greeting."}],
            },
            stream=True,
            catch_response=True,
            name="/v1/chat/completions [stream]",
        ) as resp:
            if resp.status_code != 200:
                resp.failure(f"HTTP {resp.status_code}")
            else:
                _ = resp.content
                resp.success()
