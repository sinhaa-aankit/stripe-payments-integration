Webhook payloads in the shape Stripe sends for API version `2026-12-16.endive`, written by hand
from Stripe's API reference (ids are fake). Tests use them to check parsing against complete
objects, not just the fields this service reads. To capture real ones from your test account:
`stripe listen --print-json` while completing a test checkout.
