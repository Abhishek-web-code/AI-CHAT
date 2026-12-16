/**
 * OpenAPI 3 spec for the AI Training Platform API.
 * Served as JSON at /api/docs.json and as Swagger UI at /api/docs.
 */

const bearer = [{ bearerAuth: [] }];
const trainingParams = [
  { name: "sources", in: "query", schema: { type: "string", default: "verified,liked,faq" }, description: "Comma-separated: verified, liked, faq" },
  { name: "kb", in: "query", schema: { type: "string" }, description: "Comma-separated knowledge base ids for FAQs. Missing = every knowledge base that is not restricted." },
  { name: "system", in: "query", schema: { type: "string" }, description: "System prompt put in every example (optional)" },
  { name: "part", in: "query", schema: { type: "string", enum: ["all", "train", "test"], default: "all" }, description: "train = about 90%, test = the other 10% (same split every time)" },
];
const id = (name: string, description: string) => ({ name, in: "path", required: true, description, schema: { type: "integer", example: 1 } });
const json = (schema: object, example?: unknown) => ({ content: { "application/json": { schema, ...(example !== undefined && { example }) } } });
const FAQ_ITEM = { type: "object", properties: { id: { type: "integer" }, question: { type: "string" }, answer: { type: "string" }, createdAt: { type: "string", format: "date-time" }, updatedAt: { type: "string", format: "date-time" }, createdBy: { type: "object", properties: { name: { type: "string", nullable: true }, email: { type: "string" } } } } };
const ok = (description: string, schema: object) => ({ description, ...json({ type: "object", properties: { success: { type: "boolean", example: true }, data: schema } }) });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const err = (description: string) => ({ description, ...json(ref("Error")) });

const common = {
  401: err("Missing or invalid token"),
  500: err("Server error"),
};

export const openapiSpec = {
  openapi: "3.0.3",
  info: {
    title: "AI Training Platform API",
    version: "1.0.0",
    description: [
      "Chat with an AI model (with web search), with your own documents (RAG), and with attached images/files.",
      "",
      "**How to try it here:**",
      "1. `POST /api/auth/register` (first user becomes ADMIN) or `POST /api/auth/login`.",
      "2. Copy `data.token` from the response.",
      "3. Click **Authorize** (top right), paste the token, and click Authorize.",
      "4. Now every request below is sent with `Authorization: Bearer <token>`.",
    ].join("\n"),
  },
  servers: [{ url: "/", description: "This server" }],
  tags: [
    { name: "Health" },
    { name: "Auth", description: "Register and log in to get a JWT token" },
    { name: "Users" },
    { name: "Chat", description: "Chat sessions, messages, image and file attachments" },
    { name: "Knowledge bases", description: "Shared document collections for RAG" },
    { name: "Documents" },
    { name: "Verified answers", description: "People-confirmed answers the bot uses first (admin only)" },
    { name: "Admin", description: "Dashboard numbers and 👍 answers (admin only)" },
    { name: "Media", description: "Pictures and short descriptions (Wikipedia) of people, places and organisations named in an answer" },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT", description: "Paste the token from /api/auth/login" },
    },
    schemas: {
      CrawlStatus: {
        type: "object",
        properties: {
          running: { type: "boolean" },
          startUrl: { type: "string" },
          maxPages: { type: "integer" },
          added: { type: "integer", description: "Pages added so far" },
          skipped: { type: "integer", description: "Pages already in the knowledge base" },
          failed: { type: "integer" },
          current: { type: "string", description: "The page being read now" },
          startedAt: { type: "string", format: "date-time" },
          finishedAt: { type: "string", format: "date-time" },
          note: { type: "string", description: "Why it stopped early, if it did" },
        },
      },
      Error: {
        type: "object",
        properties: {
          success: { type: "boolean", example: false },
          message: { type: "string", example: "Invalid email or password" },
          errors: { type: "object", description: "Field validation errors (400)" },
        },
      },
      User: {
        type: "object",
        properties: {
          id: { type: "integer", example: 1 },
          email: { type: "string", format: "email" },
          name: { type: "string", nullable: true },
          role: { type: "string", enum: ["USER", "ADMIN"] },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      AuthResult: {
        type: "object",
        properties: { user: ref("User"), token: { type: "string", description: "JWT, valid for JWT_EXPIRES_IN (default 7 days)" } },
      },
      ChatSession: {
        type: "object",
        properties: {
          id: { type: "integer", example: 1 },
          title: { type: "string", nullable: true },
          userId: { type: "integer", example: 1 },
          knowledgeBaseId: { type: "integer", example: 1, nullable: true, description: "When set, answers come only from this knowledge base" },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      Source: {
        type: "object",
        properties: {
          n: { type: "integer", description: "Citation number used in the answer, e.g. [1]" },
          documentId: { oneOf: [{ type: "integer" }, { type: "string" }], description: "Knowledge-base document id (number); chat file id (string); \"\" for web results" },
          fileName: { type: "string" },
          page: { type: "integer", nullable: true },
          score: { type: "number" },
          snippet: { type: "string" },
          url: { type: "string", description: "Web search results only" },
          verified: { type: "boolean", description: "A verified answer that was used" },
        },
      },
      VerifiedAnswer: {
        type: "object",
        properties: {
          id: { type: "integer", example: 1 },
          question: { type: "string", example: "Yogi Adityanath ka birthday kab hai?" },
          answer: { type: "string", example: "Yogi Adityanath ka janm 5 June 1972 ko hua tha." },
          botAnswer: { type: "string", nullable: true, description: "The bot's answer the user marked wrong (👎 reports)" },
          status: { type: "string", enum: ["active", "pending"], description: "pending = waiting for the admin; answer may still be empty" },
          uses: { type: "integer", description: "How often it was offered to the model" },
          messageId: { type: "integer", nullable: true, description: "The corrected assistant message" },
          createdBy: { type: "object", nullable: true, properties: { id: { type: "integer" }, name: { type: "string" }, email: { type: "string" } } },
          createdAt: { type: "string", format: "date-time" },
          updatedAt: { type: "string", format: "date-time" },
        },
      },
      ChatMessage: {
        type: "object",
        properties: {
          id: { type: "integer", example: 1 },
          sessionId: { type: "integer", example: 1 },
          role: { type: "string", enum: ["user", "assistant"] },
          content: { type: "string", description: "Markdown; math as $...$ / $$...$$" },
          sources: { type: "string", nullable: true, description: "JSON string: Source[] (document answers only)" },
          attachments: { type: "string", nullable: true, description: "JSON string: attached images/files" },
          tokensUsed: { type: "integer", nullable: true },
          feedback: { type: "string", nullable: true, enum: ["up", "down"] },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      FileAttachment: {
        type: "object",
        properties: {
          kind: { type: "string", example: "document" },
          id: { type: "string", format: "uuid", description: "Pass in `documents` when sending a message" },
          name: { type: "string", example: "policy.pdf" },
          file: { type: "string" },
          mimeType: { type: "string" },
          size: { type: "integer" },
          chunks: { type: "integer" },
          chars: { type: "integer" },
          pages: { type: "integer", nullable: true },
          ocr: { type: "boolean", description: "True if the PDF was scanned and read with OCR" },
        },
      },
      KnowledgeBase: {
        type: "object",
        properties: {
          id: { type: "integer", example: 1 },
          name: { type: "string" },
          description: { type: "string", nullable: true },
          ownerId: { type: "integer", example: 1 },
          visibility: { type: "string", enum: ["all", "restricted"], description: "all = every user; restricted = owner, admins and members only" },
          documentCount: { type: "integer" },
          memberCount: { type: "integer", description: "Users added to a restricted knowledge base" },
          faqCount: { type: "integer", description: "Questions in its FAQ" },
          owner: { type: "object", properties: { name: { type: "string", nullable: true }, email: { type: "string" } } },
          createdAt: { type: "string", format: "date-time" },
        },
      },
      Document: {
        type: "object",
        properties: {
          id: { type: "integer", example: 1 },
          originalName: { type: "string" },
          mimeType: { type: "string" },
          sizeBytes: { type: "integer" },
          status: { type: "string", enum: ["UPLOADED", "PROCESSING", "INDEXED", "FAILED"] },
          error: { type: "string", nullable: true },
          chunkCount: { type: "integer" },
          knowledgeBaseId: { type: "integer", example: 1, nullable: true },
          sourceUrl: { type: "string", nullable: true, description: "Set for pages imported from a website" },
          version: { type: "string", nullable: true, example: "v3" },
          effectiveDate: { type: "string", format: "date", nullable: true },
          validUntil: { type: "string", format: "date", nullable: true },
          age: {
            type: "object",
            description: "How current it is. Without effectiveDate the year in the file name is used; older than DOC_STALE_MONTHS = old.",
            properties: {
              status: { type: "string", enum: ["ok", "old", "expired"] },
              label: { type: "string", example: "v3 · from 2023 · valid until 31 Mar 2025" },
              warning: { type: "string", nullable: true },
            },
          },
          createdAt: { type: "string", format: "date-time" },
        },
      },
    },
  },
  paths: {
    // ---------------- Health ----------------
    "/api/health": {
      get: {
        tags: ["Health"],
        summary: "Server, database and Groq status",
        responses: {
          200: { description: "All good", ...json({ type: "object" }, { status: "ok", uptime: 12.3, services: { database: "up", groq: "configured" } }) },
          503: { description: "Database down" },
        },
      },
    },

    // ---------------- Auth ----------------
    "/api/auth/register": {
      post: {
        tags: ["Auth"],
        summary: "Create an account (the first user becomes ADMIN)",
        requestBody: {
          required: true,
          ...json(
            {
              type: "object",
              required: ["email", "password"],
              properties: { email: { type: "string", format: "email" }, password: { type: "string", minLength: 8 }, name: { type: "string" } },
            },
            { email: "user@company.com", password: "Secret@123", name: "Your Name" },
          ),
        },
        responses: { 201: ok("Account created", ref("AuthResult")), 400: err("Validation failed"), 409: err("Email already registered") },
      },
    },
    "/api/auth/login": {
      post: {
        tags: ["Auth"],
        summary: "Log in and get a token",
        requestBody: {
          required: true,
          ...json(
            { type: "object", required: ["email", "password"], properties: { email: { type: "string", format: "email" }, password: { type: "string" } } },
            { email: "user@company.com", password: "Secret@123" },
          ),
        },
        description: "5 wrong passwords for an email (or 20 from one IP) within 15 minutes lock logins for 15 minutes (429).",
        responses: {
          200: ok("Logged in; copy data.token and click Authorize", ref("AuthResult")),
          401: err("Invalid email or password"),
          429: err("Too many failed attempts; details.retryAfterSeconds says how long to wait"),
        },
      },
    },
    "/api/auth/change-password": {
      post: {
        tags: ["Auth"],
        summary: "Change your own password",
        description: "Password rule: 8+ characters with a letter and a number. Tokens issued before are revoked (other devices are logged out); the response has a new token for this device.",
        security: bearer,
        requestBody: {
          required: true,
          ...json(
            { type: "object", required: ["currentPassword", "newPassword"], properties: { currentPassword: { type: "string" }, newPassword: { type: "string", minLength: 8 } } },
            { currentPassword: "Secret@123", newPassword: "NewSecret@456" },
          ),
        },
        responses: { 200: ok("Changed; use the new token", ref("AuthResult")), 400: err("Current password is incorrect / weak new password"), 429: err("Too many failed attempts"), ...common },
      },
    },
    "/api/auth/forgot-password": {
      post: {
        tags: ["Auth"],
        summary: "Forgot password: ask for a reset link",
        description:
          "With e-mail set up (SMTP_HOST and APP_URL) a one-time link (valid RESET_LINK_MINUTES) is e-mailed; otherwise the request waits for an admin " +
          "(`GET /api/admin/password-resets`). The answer is the same whether or not the e-mail has an account. Limit: 3 per e-mail and 10 per IP per hour.",
        requestBody: { required: true, ...json({ type: "object", required: ["email"], properties: { email: { type: "string", format: "email" } } }, { email: "user@company.com" }) },
        responses: {
          200: ok("Request taken", { type: "object", properties: { via: { type: "string", enum: ["email", "admin"] }, message: { type: "string" } } }),
          400: err("Not an e-mail address"),
          429: err("Too many requests"),
        },
      },
    },
    "/api/auth/reset-password/check": {
      post: {
        tags: ["Auth"],
        summary: "Check a reset link",
        description: "`token` is the `reset` value of the link (`/?reset=…`).",
        requestBody: { required: true, ...json({ type: "object", required: ["token"], properties: { token: { type: "string" } } }) },
        responses: {
          200: ok("Valid", { type: "object", properties: { email: { type: "string", example: "ab•••@company.com" }, expiresAt: { type: "string", format: "date-time" } } }),
          400: err("Invalid, used or expired link"),
        },
      },
    },
    "/api/auth/reset-password": {
      post: {
        tags: ["Auth"],
        summary: "Set a new password with a reset link",
        description: "The link works once. The user is logged out everywhere else and logged in here (the response has the token).",
        requestBody: {
          required: true,
          ...json({ type: "object", required: ["token", "newPassword"], properties: { token: { type: "string" }, newPassword: { type: "string", minLength: 8 } } }),
        },
        responses: { 200: ok("Password changed; logged in", ref("AuthResult")), 400: err("Invalid, used or expired link / weak password") },
      },
    },

    // ---------------- Users ----------------
    "/api/users/me": {
      get: { tags: ["Users"], summary: "Current user", security: bearer, responses: { 200: ok("Current user", ref("User")), ...common } },
    },
    "/api/users/login-attempts": {
      get: {
        tags: ["Users"],
        summary: "Admin: login history and current locks",
        description: "Every login, sign-up, password change and admin reset (kept 90 days). `locked` lists emails that are locked right now.",
        security: bearer,
        parameters: [
          { name: "email", in: "query", schema: { type: "string" } },
          { name: "userId", in: "query", schema: { type: "integer" } },
          { name: "failed", in: "query", schema: { type: "boolean" }, description: "Only failed attempts" },
          { name: "take", in: "query", schema: { type: "integer", default: 100, maximum: 500 } },
        ],
        responses: {
          200: {
            description: "Attempts, newest first",
            ...json({
              type: "object",
              properties: {
                success: { type: "boolean" },
                data: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, email: { type: "string" }, ip: { type: "string" }, kind: { type: "string", enum: ["login", "change-password", "register", "admin-reset", "admin-unlock"] }, success: { type: "boolean" }, reason: { type: "string", nullable: true, enum: ["wrong_password", "unknown_email", "locked", "disabled", null] }, userId: { type: "integer", nullable: true }, createdAt: { type: "string", format: "date-time" } } } },
                locked: { type: "array", items: { type: "object", properties: { email: { type: "string" }, lockedUntil: { type: "string", format: "date-time" } } } },
              },
            }),
          },
          403: err("Not an admin"),
          ...common,
        },
      },
    },
    "/api/users/{id}": {
      patch: {
        tags: ["Users"],
        summary: "Admin: change name, role or active status",
        description: "A disabled user cannot log in and their sessions stop working. You cannot demote or disable yourself, and one active admin must remain.",
        security: bearer,
        parameters: [id("id", "User id")],
        requestBody: {
          required: true,
          ...json(
            { type: "object", properties: { name: { type: "string" }, role: { type: "string", enum: ["USER", "ADMIN"] }, isActive: { type: "boolean" }, dailyLimit: { type: "integer", nullable: true, minimum: 0, description: "Questions per day: null = the default (USER_DAILY_LIMIT), 0 = no limit" } } },
            { isActive: false },
          ),
        },
        responses: { 200: ok("Updated user", ref("User")), 400: err("Not allowed (yourself / last admin)"), 403: err("Not an admin"), 404: err("User not found"), ...common },
      },
    },
    "/api/users/{id}/unlock": {
      post: {
        tags: ["Users"],
        summary: "Admin: remove a login lock",
        security: bearer,
        parameters: [id("id", "User id")],
        responses: { 200: ok("Unlocked", ref("User")), 403: err("Not an admin"), 404: err("User not found"), ...common },
      },
    },
    "/api/chat/usage": {
      get: {
        tags: ["Chat"],
        summary: "Questions asked today and the daily limit",
        description: "The day runs midnight to midnight IST. `limit`/`remaining` are null when there is no limit (admins). Over the limit, sending a message returns 429.",
        security: bearer,
        responses: { 200: ok("Usage", { type: "object", properties: { used: { type: "integer" }, limit: { type: "integer", nullable: true }, remaining: { type: "integer", nullable: true }, resetsAt: { type: "string", format: "date-time" } } }), ...common },
      },
    },
    "/api/admin/eval-cases": {
      get: { tags: ["Admin"], summary: "Test cases added from wrong answers", security: bearer, responses: { 200: ok("Newest first", { type: "array", items: { type: "object" } }), 403: err("Not an admin"), ...common } },
      post: {
        tags: ["Admin"],
        summary: "Add a question to the test set",
        description: "`expect`: words the right answer must contain; groups separated by `;`, alternatives by `|` (\"Bhishma; Vyasa|Vyas\"). The language is taken from the question. Run by `npm run eval -- answers` and the nightly quality check.",
        security: bearer,
        requestBody: { required: true, ...json({ type: "object", required: ["question", "expect"], properties: { question: { type: "string" }, expect: { type: "string" }, messageId: { type: "integer" } } }, { question: "Bhagavad Gita Mahabharata ke kis parva mein hai?", expect: "Bhishma" }) },
        responses: { 201: ok("Added", { type: "object" }), 409: err("Already in the test set"), 403: err("Not an admin"), ...common },
      },
    },
    "/api/admin/eval-cases/{id}": {
      delete: { tags: ["Admin"], summary: "Remove a test case", security: bearer, parameters: [{ name: "id", in: "path", required: true, schema: { type: "integer" } }], responses: { 204: { description: "Removed" }, 404: err("Not found"), ...common } },
    },
    "/api/admin/quality": {
      get: {
        tags: ["Admin"],
        summary: "Quality checks: latest runs and the next nightly run",
        description: "Each run asks part of the test set (AUTO_EVAL_CASES questions, the next part each night, plus cases from wrong answers) and records the accuracy and the wrong answers.",
        security: bearer,
        responses: { 200: ok("Runs, newest first", { type: "object" }), 403: err("Not an admin"), ...common },
      },
    },
    "/api/admin/quality/run": {
      post: {
        tags: ["Admin"],
        summary: "Start a quality check now",
        description: "Runs in the background. Not started (status `skipped`) when the main model has too few requests left today for the users.",
        security: bearer,
        responses: { 202: ok("Started or skipped", { type: "object" }), 409: err("A check is already running"), 403: err("Not an admin"), ...common },
      },
    },
    "/api/admin/training-data": {
      get: {
        tags: ["Admin"],
        summary: "Training data for fine-tuning: what can be exported",
        description: "Counts of active verified answers, 👍 answers (stand-alone questions only, with the reasons others are left out) and FAQs per knowledge base (restricted ones marked).",
        security: bearer,
        responses: { 200: ok("Counts", { type: "object" }), 403: err("Not an admin"), ...common },
      },
    },
    "/api/admin/training-data/preview": {
      get: {
        tags: ["Admin"],
        summary: "Count and first lines of the training file",
        security: bearer,
        parameters: trainingParams,
        responses: { 200: ok("count, total, testCount, bySource, skipped, examples", { type: "object" }), 400: err("Bad options"), 403: err("Not an admin"), ...common },
      },
    },
    "/api/admin/training-data/export": {
      get: {
        tags: ["Admin"],
        summary: "Download the training file (JSONL)",
        description: 'One example per line in the chat format Unsloth, Axolotl, OpenAI and Gemini fine-tuning read: `{"messages":[{"role":"system",…},{"role":"user",…},{"role":"assistant",…}]}`. Citations like [1] are removed and repeated questions kept once. The `X-Example-Count` header gives the number of lines.',
        security: bearer,
        parameters: trainingParams,
        responses: { 200: { description: "JSONL file", content: { "application/x-ndjson": { schema: { type: "string" } } } }, 400: err("Bad options"), 403: err("Not an admin"), ...common },
      },
    },
    "/api/media/entities": {
      post: {
        tags: ["Media"],
        summary: "Picture + description for names in an answer",
        description: "Looks up each name on Wikipedia (English, or Hindi for Devanagari names). Only confident matches come back: every word of the name must be in the page title, and disambiguation pages are skipped. Lookups are kept in the database (media_entities; found names for 30 days, misses for 3). With messageId, the cards are also saved with that answer (chat_messages.media) and come back with the chat's messages.",
        security: bearer,
        requestBody: { required: true, ...json(
          { type: "object", required: ["names"], properties: { names: { type: "array", minItems: 1, maxItems: 10, items: { type: "string" } }, messageId: { type: "integer", description: "Your assistant message to save the cards with" } } },
          { names: ["Mukesh Ambani", "Reliance Industries"], messageId: 236 },
        ) },
        responses: {
          200: ok("Matches, in the order asked (names without a match are left out)", { type: "array", items: { type: "object", properties: {
            name: { type: "string" }, title: { type: "string" }, description: { type: "string" }, extract: { type: "string" },
            image: { type: "string" }, imageLarge: { type: "string" }, url: { type: "string" } } } }),
          404: err("Message not found (or not yours)"),
          ...common,
        },
      },
    },
    "/api/admin/stats": {
      get: {
        tags: ["Admin"],
        summary: "Dashboard numbers",
        description: "Users, questions (today / week / total), 👍/👎 and satisfaction, verified answers, documents, logins in the last 24h, AI status, questions per day (14 days) and the most active users.",
        security: bearer,
        responses: { 200: ok("Stats", { type: "object" }), 403: err("Not an admin"), ...common },
      },
    },
    "/api/admin/password-resets": {
      get: {
        tags: ["Admin"],
        summary: "Forgot-password requests waiting for an admin",
        description: "`email`: whether reset links are e-mailed. `requests`: waiting requests (status pending) and links made but not used yet (status sent).",
        security: bearer,
        responses: { 200: ok("Requests", { type: "object", properties: { email: { type: "boolean" }, requests: { type: "array", items: { type: "object" } } } }), 403: err("Not an admin"), ...common },
      },
    },
    "/api/admin/password-resets/{id}/link": {
      post: {
        tags: ["Admin"],
        summary: "Make the reset link for a request",
        description: "A one-time link, valid 24 hours, for the admin to send to the user. A link made earlier for the request stops working.",
        security: bearer,
        parameters: [id("id", "Request id")],
        responses: { 200: ok("Link", { type: "object", properties: { link: { type: "string" }, expiresAt: { type: "string", format: "date-time" } } }), 400: err("Account disabled"), 403: err("Not an admin"), 404: err("Not found"), ...common },
      },
    },
    "/api/admin/password-resets/{id}/dismiss": {
      post: {
        tags: ["Admin"],
        summary: "Close a request without a link",
        security: bearer,
        parameters: [id("id", "Request id")],
        responses: { 204: { description: "Closed" }, 403: err("Not an admin"), 404: err("Not found"), ...common },
      },
    },
    "/api/users/{id}/reset-link": {
      post: {
        tags: ["Users"],
        summary: "Admin: a one-time reset link for a user",
        description: "Valid 24 hours; the admin sends it to the user. Their other open reset requests close.",
        security: bearer,
        parameters: [id("id", "User id")],
        responses: { 200: ok("Link", { type: "object", properties: { link: { type: "string" }, expiresAt: { type: "string", format: "date-time" } } }), 400: err("Account disabled"), 403: err("Not an admin"), 404: err("User not found"), ...common },
      },
    },
    "/api/admin/liked-answers": {
      get: {
        tags: ["Admin"],
        summary: "Answers marked 👍 that are not verified yet",
        security: bearer,
        parameters: [{ name: "take", in: "query", schema: { type: "integer", default: 50, maximum: 200 } }],
        responses: {
          200: ok("Newest first", { type: "array", items: { type: "object", properties: { messageId: { type: "integer" }, question: { type: "string" }, answer: { type: "string" }, likedBy: { type: "object" }, createdAt: { type: "string", format: "date-time" } } } }),
          403: err("Not an admin"),
          ...common,
        },
      },
    },
    "/api/admin/liked-answers/{messageId}/verify": {
      post: {
        tags: ["Admin"],
        summary: "Make a 👍 answer a verified answer",
        description: "Question and answer are optional edits. Without a question, a follow-up like \"aur uska?\" is rewritten into a full question.",
        security: bearer,
        parameters: [id("messageId", "Assistant message id")],
        requestBody: { required: false, ...json({ type: "object", properties: { question: { type: "string" }, answer: { type: "string" } } }, { answer: "Hirakud Dam is in Odisha." }) },
        responses: { 201: ok("Verified answer created", { type: "object" }), 404: err("Answer not found"), 409: err("Already verified"), 403: err("Not an admin"), ...common },
      },
    },
    "/api/users/{id}/reset-password": {
      post: {
        tags: ["Users"],
        summary: "Admin: set a new password for a user",
        description: "For forgotten passwords. The user is logged out everywhere and must log in with the new password.",
        security: bearer,
        parameters: [id("id", "User id")],
        requestBody: { required: true, ...json({ type: "object", required: ["newPassword"], properties: { newPassword: { type: "string", minLength: 8 } } }, { newPassword: "Welcome@2026" }) },
        responses: { 200: ok("Password reset", ref("User")), 400: err("Weak password"), 403: err("Not an admin"), 404: err("User not found"), ...common },
      },
    },
    "/api/users": {
      get: {
        tags: ["Users"],
        summary: "All users (ADMIN only)",
        security: bearer,
        responses: { 200: ok("Users", { type: "array", items: ref("User") }), 403: err("Not an admin"), ...common },
      },
    },

    // ---------------- Chat ----------------
    "/api/chat/sessions": {
      get: {
        tags: ["Chat"],
        summary: "My chat sessions (newest first)",
        security: bearer,
        responses: { 200: ok("Sessions", { type: "array", items: ref("ChatSession") }), ...common },
      },
      post: {
        tags: ["Chat"],
        summary: "Start a new chat",
        description: "Leave `knowledgeBaseId` out for a general chat (AI + web search). Set it to answer only from that knowledge base.",
        security: bearer,
        requestBody: {
          ...json(
            { type: "object", properties: { title: { type: "string" }, knowledgeBaseId: { type: "integer", example: 1 } } },
            {},
          ),
        },
        responses: { 201: ok("Created", ref("ChatSession")), ...common },
      },
    },
    "/api/chat/sessions/{sessionId}": {
      patch: {
        tags: ["Chat"],
        summary: "Rename a chat or change its knowledge base",
        security: bearer,
        parameters: [id("sessionId", "Chat session id")],
        requestBody: {
          required: true,
          ...json(
            { type: "object", properties: { title: { type: "string" }, knowledgeBaseId: { type: "integer", example: 1, nullable: true } } },
            { knowledgeBaseId: null },
          ),
        },
        responses: { 200: ok("Updated", ref("ChatSession")), 404: err("Not found"), ...common },
      },
      delete: {
        tags: ["Chat"],
        summary: "Delete a chat (with its messages and attachments)",
        security: bearer,
        parameters: [id("sessionId", "Chat session id")],
        responses: { 204: { description: "Deleted" }, 404: err("Not found"), ...common },
      },
    },
    "/api/chat/sessions/{sessionId}/messages": {
      get: {
        tags: ["Chat"],
        summary: "Messages of a chat (oldest first)",
        security: bearer,
        parameters: [id("sessionId", "Chat session id")],
        responses: { 200: ok("Messages", { type: "array", items: ref("ChatMessage") }), 404: err("Not found"), ...common },
      },
      post: {
        tags: ["Chat"],
        summary: "Ask a question (optionally with images or attached files)",
        description: [
          "Saves your message and returns the assistant's reply.",
          "",
          "- `images`: up to 4 data URLs (`data:image/png;base64,...`, max 4 MB each). Answered by the vision model.",
          "- `documents`: up to 5 ids returned by `POST /api/chat/sessions/{sessionId}/files`.",
          "- `stream: true` returns **Server-Sent Events** instead of JSON: `data: {\"delta\":\"...\"}` chunks, then `event: done` with the saved message (Swagger UI shows the raw stream).",
          "",
          "The reply is in the same language as the question (English, Hindi or Hinglish).",
        ].join("\n"),
        security: bearer,
        parameters: [id("sessionId", "Chat session id")],
        requestBody: {
          required: true,
          ...json(
            {
              type: "object",
              properties: {
                content: { type: "string", maxLength: 8000 },
                images: { type: "array", maxItems: 4, items: { type: "string" } },
                documents: { type: "array", maxItems: 5, items: { type: "string", format: "uuid" } },
                stream: { type: "boolean", default: false },
              },
            },
            { content: "UP ke CM kaun hain?" },
          ),
        },
        responses: {
          200: ok("Assistant reply", ref("ChatMessage")),
          400: err("Empty message / bad image / unknown file id"),
          404: err("Chat not found"),
          413: err("Request too large"),
          429: err("AI usage limit reached, try again later"),
          ...common,
        },
      },
    },
    "/api/chat/sessions/{sessionId}/files": {
      post: {
        tags: ["Chat"],
        summary: "Attach files to a chat (PDF, DOCX, PPTX, XLSX, CSV, TXT, MD)",
        description:
          "Each file is read (scanned PDFs via OCR) and indexed before the response. Send the returned `id`s in `documents` when asking a question. Files stay available for the whole chat.",
        security: bearer,
        parameters: [id("sessionId", "Chat session id")],
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                required: ["files"],
                properties: { files: { type: "array", maxItems: 5, items: { type: "string", format: "binary" } } },
              },
            },
          },
        },
        responses: {
          201: {
            description: "Processed (some files may be in `errors`)",
            ...json({
              type: "object",
              properties: {
                success: { type: "boolean" },
                data: { type: "array", items: ref("FileAttachment") },
                errors: { type: "array", items: { type: "object", properties: { name: { type: "string" }, message: { type: "string" } } } },
              },
            }),
          },
          400: err("Unsupported file type / too large"),
          422: err("No file could be read"),
          ...common,
        },
      },
    },
    "/api/chat/sessions/{sessionId}/attachments/{file}": {
      get: {
        tags: ["Chat"],
        summary: "Download an attached image or file (owner only)",
        security: bearer,
        parameters: [id("sessionId", "Chat session id"), { name: "file", in: "path", required: true, schema: { type: "string" }, description: "`file` value from the message's attachments" }],
        responses: { 200: { description: "The file" }, 404: err("Not found"), ...common },
      },
    },

    // ---------------- Knowledge bases ----------------
    "/api/knowledge-bases": {
      get: {
        tags: ["Knowledge bases"],
        summary: "Knowledge bases you can use",
        description: "Restricted knowledge bases are listed only for their owner, admins and members.",
        security: bearer,
        responses: { 200: ok("Knowledge bases", { type: "array", items: ref("KnowledgeBase") }), ...common },
      },
      post: {
        tags: ["Knowledge bases"],
        summary: "Create a knowledge base",
        security: bearer,
        requestBody: {
          required: true,
          ...json(
            { type: "object", required: ["name"], properties: { name: { type: "string" }, description: { type: "string" } } },
            { name: "HR Policies", description: "Leave, travel and salary policies" },
          ),
        },
        responses: { 201: ok("Created", ref("KnowledgeBase")), ...common },
      },
    },
    "/api/knowledge-bases/{id}": {
      patch: {
        tags: ["Knowledge bases"],
        summary: "Rename / change description (owner or ADMIN)",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        requestBody: { required: true, ...json({ type: "object", properties: { name: { type: "string" }, description: { type: "string" } } }) },
        responses: { 200: ok("Updated", ref("KnowledgeBase")), 403: err("Not the owner"), 404: err("Not found"), ...common },
      },
      delete: {
        tags: ["Knowledge bases"],
        summary: "Delete with all its documents (owner or ADMIN)",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        responses: { 204: { description: "Deleted" }, 403: err("Not the owner"), 404: err("Not found"), ...common },
      },
    },
    "/api/knowledge-bases/{id}/report": {
      get: {
        tags: ["Knowledge bases"],
        summary: "Usage report (owner or ADMIN)",
        description:
          "Over the last `days` days (default 30, max 365): questions asked with this knowledge base, how many were answered from it " +
          "(the answer cites one of its documents), how often each document was cited (unused ones too), questions it could not answer " +
          "(grouped, most asked first; greetings left out), answers marked 👎 with their reason, and the most used FAQ answers.",
        security: bearer,
        parameters: [id("id", "Knowledge base id"), { name: "days", in: "query", schema: { type: "integer", default: 30, minimum: 1, maximum: 365 } }],
        responses: {
          200: ok("Report", {
            type: "object",
            properties: {
              days: { type: "integer" },
              since: { type: "string", format: "date-time" },
              totals: { type: "object", properties: { questions: { type: "integer" }, answered: { type: "integer" }, unanswered: { type: "integer" }, up: { type: "integer" }, down: { type: "integer" } } },
              documents: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, name: { type: "string" }, faq: { type: "boolean" }, status: { type: "string" }, uses: { type: "integer" }, lastUsed: { type: "string", format: "date-time", nullable: true } } } },
              faq: { type: "array", items: { type: "object", properties: { question: { type: "string" }, uses: { type: "integer" } } } },
              unanswered: { type: "array", items: { type: "object", properties: { question: { type: "string" }, count: { type: "integer" }, lastAsked: { type: "string", format: "date-time" } } } },
              disliked: { type: "array", items: { type: "object", properties: { question: { type: "string" }, reason: { type: "string", nullable: true }, at: { type: "string", format: "date-time" }, messageId: { type: "integer" } } } },
            },
          }),
          403: err("Not the owner"),
          404: err("Not found"),
          ...common,
        },
      },
    },
    "/api/knowledge-bases/{id}/faqs": {
      get: {
        tags: ["Knowledge bases"],
        summary: "FAQ written in the app",
        description: "`status` is the indexing status of the FAQ (null when it has no questions).",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        responses: {
          200: ok("FAQ", { type: "object", properties: { status: { type: "string", nullable: true, enum: ["UPLOADED", "PROCESSING", "INDEXED", "FAILED"] }, error: { type: "string", nullable: true }, items: { type: "array", items: FAQ_ITEM } } }),
          404: err("Not found"),
          ...common,
        },
      },
      post: {
        tags: ["Knowledge bases"],
        summary: "Add a question and its answer (owner or ADMIN)",
        description: "No file needed. Indexed in the background in a few seconds; answers cite it as “FAQ”.",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        requestBody: { required: true, ...json({ type: "object", required: ["question", "answer"], properties: { question: { type: "string" }, answer: { type: "string" } } }, { question: "What are the office hours?", answer: "9:30 AM to 6:00 PM, Monday to Friday." }) },
        responses: { 201: ok("Added", FAQ_ITEM), 400: err("Validation failed"), 403: err("Not the owner"), 409: err("Question already in the FAQ"), ...common },
      },
    },
    "/api/knowledge-bases/{id}/faqs/{faqId}": {
      patch: {
        tags: ["Knowledge bases"],
        summary: "Edit a FAQ entry (owner or ADMIN)",
        security: bearer,
        parameters: [id("id", "Knowledge base id"), id("faqId", "FAQ id")],
        requestBody: { required: true, ...json({ type: "object", properties: { question: { type: "string" }, answer: { type: "string" } } }) },
        responses: { 200: ok("Updated", FAQ_ITEM), 403: err("Not the owner"), 404: err("Not found"), ...common },
      },
      delete: {
        tags: ["Knowledge bases"],
        summary: "Delete a FAQ entry (owner or ADMIN)",
        security: bearer,
        parameters: [id("id", "Knowledge base id"), id("faqId", "FAQ id")],
        responses: { 204: { description: "Deleted" }, 403: err("Not the owner"), 404: err("Not found"), ...common },
      },
    },
    "/api/knowledge-bases/{id}/urls": {
      post: {
        tags: ["Knowledge bases"],
        summary: "Import a web page or online PDF by its link (owner or ADMIN)",
        description:
          "Downloads the page (HTML, PDF or plain text, up to MAX_UPLOAD_MB), keeps its readable text and indexes it like an uploaded file. " +
          "Only public http(s) sites: localhost and private-network addresses are refused, on every redirect too. Use `POST /api/documents/{id}/reprocess` to refresh it later.\n\n" +
          "With `crawl: true` the whole website is imported in the background, starting from this link (any page of the site) and the site's home page: " +
          "pages of the same site are followed by their links (up to 3 clicks deep, then the sitemap), up to `maxPages`. Login, cart, sign-up and search pages, " +
          "pages with `?query` and pages the site's robots.txt disallows are skipped, as are pages already in the knowledge base. The answer is 202 with the progress; " +
          "follow it with `GET /api/knowledge-bases/{id}/crawl`.",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        requestBody: {
          required: true,
          ...json(
            {
              type: "object",
              required: ["url"],
              properties: {
                url: { type: "string", format: "uri" },
                crawl: { type: "boolean", default: false, description: "Import the whole website, not just this page" },
                maxPages: { type: "integer", minimum: 1, maximum: 60, default: 20, description: "With crawl: the most pages to add" },
              },
            },
            { url: "https://example.com/pricing", crawl: true, maxPages: 30 },
          ),
        },
        responses: {
          202: ok("Queued for indexing (one page), or the website import started (crawl)", { oneOf: [ref("Document"), { type: "object", properties: { crawl: ref("CrawlStatus") } }] }),
          400: err("Not a public page / not HTML, PDF or text / too large / site unreachable"),
          403: err("Not the owner"),
          404: err("Not found"),
          409: err("This link is already in the knowledge base / a website import is already running"),
          ...common,
        },
      },
    },
    "/api/knowledge-bases/{id}/crawl": {
      get: {
        tags: ["Knowledge bases"],
        summary: "Progress of the website import (owner or ADMIN)",
        description: "The latest website import of this knowledge base since the server started, or null.",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        responses: { 200: ok("Progress", { allOf: [ref("CrawlStatus")], nullable: true }), 403: err("Not the owner"), 404: err("Not found"), ...common },
      },
    },
    "/api/knowledge-bases/{id}/access": {
      get: {
        tags: ["Knowledge bases"],
        summary: "Who can use it (owner or ADMIN)",
        description: "Visibility, member ids and the active users who can be added. Admins and the owner always have access.",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        responses: {
          200: ok("Access", {
            type: "object",
            properties: {
              visibility: { type: "string", enum: ["all", "restricted"] },
              ownerId: { type: "integer" },
              memberIds: { type: "array", items: { type: "integer" } },
              users: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, name: { type: "string", nullable: true }, email: { type: "string" }, role: { type: "string" } } } },
            },
          }),
          403: err("Not the owner"),
          404: err("Not found"),
          ...common,
        },
      },
      put: {
        tags: ["Knowledge bases"],
        summary: "Set who can use it (owner or ADMIN)",
        description: "`restricted`: only the owner, admins and `memberIds` can see it, chat with it or read its documents (others get 404; their existing chats with it get 403). `all`: everyone.",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        requestBody: {
          required: true,
          ...json(
            { type: "object", required: ["visibility"], properties: { visibility: { type: "string", enum: ["all", "restricted"] }, memberIds: { type: "array", items: { type: "integer" } } } },
            { visibility: "restricted", memberIds: [2] },
          ),
        },
        responses: { 200: ok("Saved (same shape as GET)", { type: "object" }), 400: err("Bad visibility or unknown user"), 403: err("Not the owner"), 404: err("Not found"), ...common },
      },
    },
    "/api/knowledge-bases/{id}/documents": {
      get: {
        tags: ["Knowledge bases"],
        summary: "Documents in a knowledge base, with indexing status",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        responses: { 200: ok("Documents", { type: "array", items: ref("Document") }), ...common },
      },
      post: {
        tags: ["Knowledge bases"],
        summary: "Upload documents (indexed in the background)",
        description: "PDF, DOCX, PPTX, XLSX, CSV, TXT, MD and pictures (JPG, PNG, WEBP). Poll `GET .../documents` until `status` is `INDEXED` (or `FAILED` with `error`). Scanned PDFs and pictures are read with the vision model.",
        security: bearer,
        parameters: [id("id", "Knowledge base id")],
        requestBody: {
          required: true,
          content: {
            "multipart/form-data": {
              schema: {
                type: "object",
                required: ["files"],
                properties: { files: { type: "array", maxItems: 10, items: { type: "string", format: "binary" } } },
              },
            },
          },
        },
        responses: { 202: ok("Accepted", { type: "array", items: ref("Document") }), 400: err("Unsupported file type / too large"), 403: err("Not the owner"), ...common },
      },
    },
    "/api/knowledge-bases/{id}/search": {
      get: {
        tags: ["Knowledge bases"],
        summary: "Test search: which passages match a question",
        security: bearer,
        parameters: [id("id", "Knowledge base id"), { name: "q", in: "query", required: true, schema: { type: "string" }, example: "notice period kitna hai" }],
        responses: { 200: ok("Matching passages", { type: "array", items: ref("Source") }), ...common },
      },
    },

    // ---------------- Documents ----------------
    "/api/documents/{id}": {
      patch: {
        tags: ["Documents"],
        summary: "Set a knowledge-base document's version and dates (owner or ADMIN)",
        description:
          "Answers that use an expired (past `validUntil`) or old document carry a warning (`sources[].warning`) and the model mentions it. " +
          "Dates are `YYYY-MM-DD`; `null` or `\"\"` clears a value.",
        security: bearer,
        parameters: [id("id", "Document id")],
        requestBody: {
          required: true,
          ...json(
            { type: "object", properties: { version: { type: "string", nullable: true }, effectiveDate: { type: "string", format: "date", nullable: true }, validUntil: { type: "string", format: "date", nullable: true } } },
            { version: "2023 edition", effectiveDate: "2023-04-01", validUntil: "2025-03-31" },
          ),
        },
        responses: { 200: ok("Updated", ref("Document")), 400: err("Bad date, or valid-until before the effective date"), 403: err("Not the owner"), 404: err("Not found"), ...common },
      },
      delete: {
        tags: ["Documents"],
        summary: "Delete a document",
        security: bearer,
        parameters: [id("id", "Document id")],
        responses: { 204: { description: "Deleted" }, 403: err("Not the owner"), 404: err("Not found"), ...common },
      },
    },
    "/api/documents/{id}/reprocess": {
      post: {
        tags: ["Documents"],
        summary: "Re-index a document (e.g. after FAILED); a website page is downloaded again first",
        security: bearer,
        parameters: [id("id", "Document id")],
        responses: { 202: { description: "Queued" }, 404: err("Not found"), ...common },
      },
    },
    "/api/chat/messages/{messageId}/feedback": {
      post: {
        tags: ["Chat"],
        summary: "👍/👎 an answer, optionally with the correct answer",
        description: "👎 reports the question and the bot's answer to the admins (Verified answers → Waiting for approval), once per message. An optional `correction` is stored as the proposed answer (active at once when sent by an admin). Taking the 👎 back removes a report that has no answer yet.",
        security: bearer,
        parameters: [id("messageId", "Assistant message id")],
        requestBody: {
          required: true,
          ...json(
            { type: "object", required: ["rating"], properties: { rating: { type: "string", enum: ["up", "down"], nullable: true }, correction: { type: "string", maxLength: 8000 }, reason: { type: "string", enum: ["wrong_fact", "outdated", "wrong_language", "off_topic", "incomplete", "other"], description: "Why the answer is wrong (👎 only); shown to admins and counted on the dashboard" } } },
            { rating: "down", reason: "wrong_fact", correction: "Yogi Adityanath ka janm 5 June 1972 ko hua tha." },
          ),
        },
        responses: {
          200: ok("Saved", { type: "object", properties: { messageId: { type: "integer" }, feedback: { type: "string", nullable: true }, verified: { ...ref("VerifiedAnswer"), nullable: true } } }),
          404: err("Message not found"),
          ...common,
        },
      },
    },
    "/api/verified-answers": {
      get: {
        tags: ["Verified answers"],
        summary: "List verified answers (pending first)",
        security: bearer,
        parameters: [{ name: "status", in: "query", schema: { type: "string", enum: ["active", "pending"] } }],
        responses: { 200: ok("Verified answers", { type: "array", items: ref("VerifiedAnswer") }), 403: err("Not an admin"), ...common },
      },
      post: {
        tags: ["Verified answers"],
        summary: "Add a verified answer (active)",
        security: bearer,
        requestBody: {
          required: true,
          ...json(
            { type: "object", required: ["question", "answer"], properties: { question: { type: "string" }, answer: { type: "string" } } },
            { question: "Office timing kya hai?", answer: "Office 9:30 AM se 6:00 PM tak, Monday se Friday." },
          ),
        },
        responses: { 201: ok("Created", ref("VerifiedAnswer")), 400: err("Validation failed"), 403: err("Not an admin"), ...common },
      },
    },
    "/api/verified-answers/{id}": {
      patch: {
        tags: ["Verified answers"],
        summary: "Edit or approve a verified answer",
        security: bearer,
        parameters: [id("id", "Verified answer id")],
        requestBody: {
          required: true,
          ...json(
            { type: "object", properties: { question: { type: "string" }, answer: { type: "string" }, status: { type: "string", enum: ["active", "pending"] } } },
            { status: "active" },
          ),
        },
        responses: { 200: ok("Updated", ref("VerifiedAnswer")), 404: err("Not found"), 403: err("Not an admin"), ...common },
      },
      delete: {
        tags: ["Verified answers"],
        summary: "Delete (or reject) a verified answer",
        security: bearer,
        parameters: [id("id", "Verified answer id")],
        responses: { 204: { description: "Deleted" }, 404: err("Not found"), 403: err("Not an admin"), ...common },
      },
    },
  },
};
