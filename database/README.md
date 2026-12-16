# Database

SQL Server, managed through Prisma (`backend/prisma/schema.prisma`).

- Host: set in `backend/.env` (`DATABASE_URL`)
- Database: `db_AI_chatbot`

## Commands (run from `backend/`)

| Task | Command |
|---|---|
| Generate client | `npm run prisma:generate` |
| Create/apply migration (dev) | `npm run prisma:migrate -- --name <name>` |
| Push schema without migration | `npm run prisma:push` |
| Browse data | `npm run prisma:studio` |

## SQL Server caveats

- Prisma does not support `enum` or `Json` on SQL Server: status fields are `String`, JSON is stored in `NVarChar(Max)`.
- SQL Server rejects multiple cascade paths, so secondary relations use `onDelete: NoAction`.
- `prisma migrate dev` needs permission to create a shadow database. If the login lacks `CREATE DATABASE`, use `npm run prisma:push` or set `shadowDatabaseUrl`.

## IDs

Every table uses an `INT IDENTITY` id (1, 2, 3 ...); foreign keys are `INT` too.
The API returns and accepts these numbers (e.g. `GET /api/chat/sessions/12/messages`); a
non-numeric id gets `400 Invalid ... id`. Exception: files attached inside a chat keep a
random file id (they are files on disk under `uploads/chat/<session id>/`, not table rows).

Databases created before this change used GUID ids. `backend/scripts/migrate-guid-to-int.ts`
moves such a database to numeric ids from a JSON backup (keeps all rows, embeddings and
relations, rewrites ids inside `chat_messages.sources`, renames `uploads/chat/<guid>` folders).
Users have to log in again afterwards (old tokens carry the GUID).
