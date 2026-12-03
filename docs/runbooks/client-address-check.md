# Runbook: checking the caller address cannot be spoofed

Sign in, `/v1` and the public `/mcp` rate limit a caller by the address the proxy in front of the server saw. The image reads it from `X-Real-IP` alone (`UJIRA_TRUST_PROXY=1`, `UJIRA_CLIENT_IP_HEADER=X-Real-IP`), because Railway's edge replaces any `X-Real-IP` a caller sends. If that ever stops being true, a caller can choose their own bucket and the limits stop meaning anything. Run this check after moving to another host or proxy, after changing either variable, and whenever Railway announces a change to its edge.

A Railway variable with the same name overrides the image. The service should set neither variable, or set exactly the values above.

## The check

It sends a burst of unauthenticated requests to a path that does not exist under `/v1`. Each one still spends a token of its address's budget (120, refilled at 10 a second) and answers `404` with `RateLimit-Remaining`. Each request claims a different address in the header under test.

```sh
target=https://ujira.co/v1/client-address-check
for header in X-Real-IP X-Forwarded-For; do
  for n in 1 2 3 4 5 6 7 8; do
    curl -s -m 15 -H "$header: 198.51.100.$n" -D - -o /dev/null "$target" \
      | tr -d '\r' | grep -i '^ratelimit-remaining' &
  done
  wait
  echo "^ $header"
done
```

## Reading it

- Safe: within each burst the values count down, such as 119, 118, 117 and on. Every claimed address landed in one bucket, the one for the address that really connected.
- Spoofable: within a burst the values stay at or near 119. Each claimed address got a bucket of its own. Set `UJIRA_TRUST_PROXY=0` on the service until the right header is known, which puts every caller behind the proxy in one shared bucket, and open an issue.

A burst costs at most 16 tokens of your own address's budget and refills within two seconds.

## Last result

On 2026-12-03 against `https://ujira.co` (edge `railway-hikari`), eight different `X-Real-IP` values counted down from 119 to 112, and eight different `X-Forwarded-For` values from 119 to 113: not spoofable.
