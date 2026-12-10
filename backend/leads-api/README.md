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


## Administrator password configuration

Set the repository Actions secret `TAPESTUDIO_ADMIN_PASSWORD_HASH` to the output of the hidden-input password hash generator. The deployment workflow passes this value to the function as `ADMIN_PASSWORD_HASH` only when the secret is present. Never commit the password or hash to source control.

After changing the secret, rerun the **TapeStudio — deploy leads API** workflow (or push a change under `backend/leads-api/`) to publish a function version with the updated environment.
