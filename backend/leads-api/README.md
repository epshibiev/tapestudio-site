# TapeStudio leads API

Cloud Function code for the public lead intake endpoint.

## Runtime settings

- Runtime: Node.js 22.
- Entry point: `index.handler`.
- YDB authentication: Yandex Cloud metadata service via `MetadataAuthService`.
- Required environment variables:
  - `ENDPOINT`: `grpcs://ydb.serverless.yandexcloud.net:2135`
  - `DATABASE`: the path portion of the YDB connection string.
  - `ALLOWED_ORIGINS`: comma-separated allowed browser origins.

## Routes

- `GET /health`: checks YDB connectivity and ensures the `leads` table exists.
- `POST /leads`: validates and stores a lead. Required: name, service, channel, contact, consent.
- `OPTIONS`: CORS preflight.

The table is created on first successful invocation if it does not exist. All submitted columns are stored as UTF-8 strings. The function does not store client IP addresses.

## Important launch restrictions

- The main website form remains disabled until the final privacy policy, operator details, consent wording, anti-spam protection, admin authentication, and retention/export process have been reviewed.
- This function currently provides intake and health routes only. It is not yet a complete production lead-management system.
