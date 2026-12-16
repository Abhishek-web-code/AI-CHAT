# AI Training Platform

Chat with an AI model (with web search), or with your own documents (RAG) and get answers with sources.

- `backend/`: Express + TypeScript + Prisma (SQL Server) + Groq + local embeddings
- `frontend/`: plain HTML/JS UI, served by the backend at `http://localhost:5000`
- `database/`: database notes

## Quick start

```bash
cd backend
cp .env.example .env   # fill in DATABASE_URL, GROQ_API_KEY, JWT_SECRET
npm install
npm run prisma:push
npm run dev            # open http://localhost:5000
```

The first user to register becomes ADMIN. The first start downloads the embedding model (~130 MB) into `vector_store/models`.

## How document Q&A (RAG) works

1. Upload files to a knowledge base (PDF, DOCX, PPTX, XLSX, CSV, TXT, MD, or JPG/PNG/WEBP pictures), or import a web page by its link.
2. In the background they are split into ~1000-character chunks and embedded locally with `Xenova/multilingual-e5-small` (Hindi + English). Vectors are stored in `document_chunks.embedding`.
3. For each question, a small model rewrites it as a standalone English query. Original + rewrite are matched against the chunks (cosine similarity).
4. The best chunks go to the model with instructions to answer **only** from them, cite `[n]`, and say so when the answer is not there. Web search is off in this mode.

### PowerPoint and pictures

- **PowerPoint (.pptx):** each slide becomes one section (cited as its slide number) with its text, tables and speaker notes.
  Works in knowledge bases and as a chat attachment. Old `.ppt` files: save them as `.pptx`.
- **Pictures (.jpg, .png, .webp), knowledge bases only:** a photo of a notice board, a scanned page or a screenshot of a slide is
  read by the vision model (`GROQ_VISION_MODEL`, or the backup when `FALLBACK_VISION=true`): all its text, plus one line describing
  any chart or diagram. Large photos are scaled down first. Each picture costs one AI request when it is indexed (not when asked about).

### Usage report

**📊 Report** on a knowledge base (owner or admin) shows, for the last 7 / 30 / 90 / 365 days:
- questions asked with it and how many were **answered from it** (the answer cites one of its documents);
- **most used documents** (how many answers cited each), and the ones no answer used;
- **questions it could not answer**, grouped and most-asked first, each with **+ Add to FAQ** to fill the gap;
- answers people marked 👎 (with the reason), and the most used FAQ answers.

Each answer records the knowledge base it was searched in (`chat_messages.knowledgeBaseId`); answers from before this
existed are counted under their chat's current knowledge base.

### FAQ (no file needed)

The **📝 FAQ** card on a knowledge base lets its owner or an admin type common questions and their answers directly
("What are the office hours?" → "9:30 AM to 6:00 PM"). They are stored in `kb_faqs` and indexed in a few seconds as one
"FAQ" document (one passage per question, kept even when very short), so answers find and cite them like any file.
Editing or deleting a question re-indexes the FAQ.

### Old and expired documents

Each knowledge-base document can carry a **version**, an **effective date** and a **valid-until** date (✎ on its row).
- Past its valid-until date it is **Expired**.
- Without dates, the year in its name counts ("HR Policy Manual 2023.pdf" → from 2023); older than `DOC_STALE_MONTHS` (24) it is **May be outdated**.
- A valid-until date in the future marks it as current.

Answers that use such a document show a yellow ⚠️ note under the answer, and the model says which document and date the answer comes from.

### Pages from a website

Besides files, a knowledge base can take a **link**: paste it under the upload box (🌐 *Import link*). Web pages, online PDFs and
plain-text files work. The page's readable text is kept and indexed like an upload: menus, scripts and forms are dropped; each small box
(a course card, a price tile) is kept on one line so a price stays with its item; table rows stay rows; the footer's contact
details (address, phone, e-mail) and the page's structured data (schema.org JSON-LD: names, prices, addresses) are kept too.
The ↻ button on such a row downloads the page again, so the knowledge base gets the latest version. For safety only public
`http(s)` sites are fetched: `localhost`, private-network and link-local addresses are refused (checked on every redirect).

**Whole website:** with **Whole website** ticked (the default), the link can be *any* page of a site: the bot reads that page and the
site's home page, follows the site's own links (up to 3 clicks deep, then its `sitemap.xml`) and adds up to 20 pages (API: up to 60),
so users can ask about anything on the site, e.g. a price that is only on the pricing page. It runs in the background with
progress shown under the box; other sites, login/cart/sign-up/search pages, links with `?query` and pages the site's `robots.txt`
forbids are skipped, and so are pages already in the knowledge base (run it again later to add new pages).

### Who can use a knowledge base

New knowledge bases are open to **everyone**. The owner or an admin can click **🔒 Access** on the knowledge base page and choose
**Only selected people** (e.g. the HR knowledge base only for HR staff). Then only the owner, admins and the ticked users can see it,
chat with it or read its documents; for anyone else it does not exist (404), and an older chat of theirs with it stops answering (403).

Scanned/image-only PDFs (no text layer) are read with OCR: up to 15 pages are rendered to images and transcribed by the vision model (`GROQ_VISION_MODEL`).

## Making answers exact

- **Verified answers (👍 / 👎):** press 👎 on a wrong answer and type the right one. It is saved as a
  *verified answer* for that question: active at once for admins, waiting for approval for others
  (admins approve under **Verified answers** in the sidebar, and can add or edit answers there).
  When a similar question is asked again, in any language, the bot gets the verified answer first,
  above its memory, web results and documents, and shows a ✅ *Verified answer* source.
  The model checks that the verified answer really fits the question (e.g. a "CEO" answer is not used for "CFO").
- **Web pages, not just snippets:** for general questions the bot searches Wikipedia (its search API: the intro
  of the best articles), Bing News, Google News and DuckDuckGo, and reads the top 3 pages, keeping the passages that
  match the question. DuckDuckGo often answers automated searches with a "challenge" page; the other sources cover for it.
- **Only results about the question:** results that share too few key words with the query are dropped
  (a search for "richest businessmen in India" no longer brings a murder case along). When the results do not hold
  the answer to a well-known, unchanging fact, the bot answers from general knowledge instead of "I could not find
  a source"; it never searches for such facts in the first place (where a place is, who wrote an old book).
- **Trusted sources first:** results from news agencies, national papers, government and reference
  sites (`backend/src/ai/search/trust.ts`) are ranked first; round-up pages for students
  ("school assembly headlines", current-affairs quizzes) are dropped. For "top news / headlines"
  questions the bot uses Google News *Top stories*; each story comes with the other outlets'
  headlines ("Also reported"), so the model can check it against several papers. The model must
  not add details that are not in the results, and web sources are always shown under the answer.
- **Hybrid document search:** knowledge bases and chat files are searched by meaning (embeddings)
  *and* by exact keywords (BM25), so codes, names and amounts like `EMP-10370` or `HR-204` are found.
  Page headers/footers and table-of-contents chunks are skipped.
- **Reranker:** the 12 best search results are read again, together with the question, by a local
  cross-encoder (`mixedbread-ai/mxbai-rerank-xsmall-v1`, ~0.7 s on CPU) and re-ordered; the top 6
  go to the model. On the HR-manual test this found the right passage at #1 far more often
  (MRR 0.78 → 0.94, 15/16 → 16/16 found).
- **Self-check:** when an answer from web results, documents or verified answers contains numbers,
  dates or amounts, a small model compares those details with the sources. If something is not in
  the sources or contradicts them, the answer is written again (in chat you briefly see
  *Checking the facts against the sources…*, and the corrected answer replaces the first one).
- **Calculator and date tool:** for questions with numbers (sums, percentages, GST, EMI, compound
  interest, days between dates, a date N days later, weekday, age), a small model only turns the
  question into operations; the results are worked out in code (`backend/src/ai/tools/compute.ts`,
  no `eval`) and given to the model as exact numbers. Today's date and date math no longer trigger a web search.
- **Answer cache:** the same standalone question (same words after normalising, same numbers,
  language, knowledge base and day) gets the stored answer instantly, with no AI call. Not for
  follow-ups or chats with files/images; web-based answers are kept 30 minutes, others
  `ANSWER_CACHE_HOURS`. A 👎 removes that answer from the cache; changing verified answers clears it.
  Query rewrites, search plans and calculation plans are also remembered for 10 minutes.
- **Smart routing:** Groq reports each model's remaining daily requests in its response headers;
  they are shown on the Admin overview. Small helper jobs (query rewrite, search planning,
  calculations, fact check) use `QUERY_REWRITE_MODEL` until it has `HELPER_RESERVE` requests left,
  then move to the backup provider, keeping the rest of the Groq quota for answers. A model with no
  requests left is skipped until its reset instead of failing a request first.
- **Language check:** a reply that comes back in the wrong language (e.g. Hinglish to an English
  question) is written again in the right one before it is shown.

## Measuring quality (`npm run eval`)

Test sets live in `backend/evals/`:

- `retrieval.json`: knowledge-base questions and a sentence the right chunk must contain.
  `npm run eval -- retrieval` reports how many are found in the top results and MRR (1.0 = always #1).
- `answers.json`: whole-bot questions (54: HR manual, general knowledge in English/Hinglish/Hindi, math,
  dates) with the facts the reply must contain and its language.
  `npm run eval -- answers` (about 3 AI calls per question; `--only id1,id2` for a few; `--only gk-...` ids
  are the general-knowledge set). The target is 95%+; check it on a fresh daily quota.

Run it before and after changing a model, prompt or search setting, and add a case whenever
the bot gets something wrong. Results are saved in `backend/evals/results/`.

Mind the free Groq limits: a full answer run (54 questions) uses about 150 requests, and `openai/gpt-oss-20b`
allows 100 requests a day (it also does the small jobs: query rewrite, search planning,
calculations, fact check). The run waits 6 s between questions (`--delay`), and questions stopped
by a rate limit show as SKIP and are not counted; run them later with `--only`.

## Admin dashboard

Admins see **Admin** in the sidebar:

- **Overview:** questions today/this week, 👍/👎 satisfaction, users, verified answers, documents,
  logins in the last 24 h, AI status (Groq, backup, rate limits), questions per day for 14 days,
  most active users, and **why answers were marked 👎** (wrong fact, outdated, wrong language, didn't answer
  the question, incomplete).
- **Users:** change role (Member/Admin), disable/enable an account (a disabled user is logged out and
  cannot log in), reset a password, remove a login lock, set a **daily question limit**. You cannot demote
  or disable yourself, and one active admin always remains.
- **Quality:** a test of the answers runs every night (`AUTO_EVAL_HOUR`, IST): `AUTO_EVAL_CASES` questions of
  the test set, the next part each night, plus the questions added from wrong answers. Shows the accuracy
  (target 95%), the answers that were wrong, and past runs; **Run now** starts one. A run does not start, and
  stops early, when the main model is low on requests, so users keep their quota.
- **Training data:** downloads the question → answer pairs people confirmed (verified answers, 👍 answers,
  knowledge-base FAQs) as a JSONL file for fine-tuning an own model (Unsloth/Axolotl, OpenAI, Gemini). 👍 answers
  to follow-up questions ("who is he?") and live questions (scores, weather) are left out; FAQs of restricted
  knowledge bases only when ticked, since a trained model answers everyone. **Keep 10% aside** gives a separate
  test file. Training it: [`training/`](training/README.md) (Colab notebook, Ollama `Modelfile`); the trained model is used through
  `FALLBACK_API_URL` / `FALLBACK_MODEL`.
- **Wrong answers → test set:** on a 👎 report (Verified answers), **Add to test set** saves the question with
  the words the right answer must contain (`Bhishma; Vyasa|Vyas`). `npm run eval` and the nightly check run it
  from then on, so a fixed mistake is checked after every change.
- **Forgot password:** the login page has **Forgot password?**. With e-mail set up (`SMTP_HOST`, `APP_URL`) the user
  gets a one-time link by e-mail (valid `RESET_LINK_MINUTES`, default 30). Without it, the request shows under
  **Admin → Users** (the tab shows how many are waiting): **Make link** copies a one-time link (valid 24 hours) that
  you send to the user yourself, after checking it is really them. **Reset link** on any user's row does the same
  without a request. Opening the link asks for the new password twice; the user is then logged in, logged out
  everywhere else, and the link stops working. The page never says whether an e-mail has an account; 3 requests
  per e-mail and 10 per IP per hour.
- **Login history:** every login, sign-up, password change, reset, unlock and reset request, with IP; filter by email or failures.
- **👍 Liked answers:** answers users liked; edit if needed and make them verified answers in one click.

## Pictures in answers

- **People, places, companies:** names in an answer (bold text, table cells, the opening lines) are looked up on Wikipedia
  (`POST /api/media/entities`). Only confident matches are used, so a name with no picture shows no picture.
  What the user asked about comes first ("where is puducherry" -> Puducherry), so the card shows the subject.
  Honorifics and spellings are handled ("Lord Krishna" -> Krishna, "Bhagwat Gita" -> Bhagavad Gita). A one-word name
  is kept only if its page fits the answer, so "Apple" in an iPhone answer does not show the fruit.
  The first match with a picture is shown as a card above the answer. Click the card or the underlined name to open
  a side panel with a bigger picture, a short description and a link to Wikipedia. Press Esc to close it.
- **News:** news results with a picture (from Bing News) are shown as cards. Each card has the picture, the headline,
  the site and date, and a short summary, and opens the article when clicked.
- **Stored in the database:** `media_entities` keeps every lookup (found names for 30 days, misses for 3), so Wikipedia
  is asked once per name. `chat_messages.media` keeps each answer's cards, so old chats show them at once.
- Not used for answers from your documents.

## Attachments in chat (like ChatGPT)

- **Images** (PNG/JPG/WEBP/GIF, up to 4 per message): paste with Ctrl+V, drag & drop, or 📎. Sent to `GROQ_VISION_MODEL`. Large images are downscaled in the browser.
- **Files** (PDF, DOCX, PPTX, XLSX, CSV, TXT, MD, up to 5 per message, 25 MB each): uploaded to `POST /api/chat/sessions/:id/files`, text extracted (OCR for scans) and embedded. Files stay available for the whole chat. Small files go to the model in full; for large ones only the passages matching the question are sent.
- Old `.doc` files are not supported: save them as `.docx`.
- Math in replies (`$...# AI Training Platform

Chat with an AI model (with web search), or with your own documents (RAG) and get answers with sources.

- `backend/`: Express + TypeScript + Prisma (SQL Server) + Groq + local embeddings
- `frontend/`: plain HTML/JS UI, served by the backend at `http://localhost:5000`
- `database/`: database notes

## Quick start

```bash
cd backend
cp .env.example .env   # fill in DATABASE_URL, GROQ_API_KEY, JWT_SECRET
npm install
npm run prisma:push
npm run dev            # open http://localhost:5000
```

The first user to register becomes ADMIN. The first start downloads the embedding model (~130 MB) into `vector_store/models`.

## How document Q&A (RAG) works

1. Upload files to a knowledge base (PDF, DOCX, PPTX, XLSX, CSV, TXT, MD, or JPG/PNG/WEBP pictures), or import a web page by its link.
2. In the background they are split into ~1000-character chunks and embedded locally with `Xenova/multilingual-e5-small` (Hindi + English). Vectors are stored in `document_chunks.embedding`.
3. For each question, a small model rewrites it as a standalone English query. Original + rewrite are matched against the chunks (cosine similarity).
4. The best chunks go to the model with instructions to answer **only** from them, cite `[n]`, and say so when the answer is not there. Web search is off in this mode.

, `$...$`) is rendered with KaTeX (served locally from `/vendor/katex`).

## API

Interactive docs (Swagger UI): **http://localhost:5000/api/docs** (OpenAPI JSON: `/api/docs.json`). Log in, copy the token, click **Authorize**, then try any endpoint.

All routes except auth and health need `Authorization: Bearer <token>`.

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | DB + Groq status |
| POST | `/api/auth/register`, `/api/auth/login` | Returns `{ user, token }` |
| POST | `/api/auth/forgot-password` | `{ email }`: e-mails a reset link, or sends the request to the admins |
| POST | `/api/auth/reset-password/check`, `/api/auth/reset-password` | `{ token }` / `{ token, newPassword }`: check a reset link / set the new password (returns `{ user, token }`) |
| GET | `/api/admin/password-resets` | Admin: reset requests waiting (`POST …/:id/link` makes the link, `POST …/:id/dismiss`) |
| GET | `/api/admin/training-data` | Admin: what can go into a training file (`…/preview` counts + first lines, `…/export` downloads the JSONL; `?sources=verified,liked,faq&kb=1,2&system=…&part=all\|train\|test`) |
| POST | `/api/users/:id/reset-link` | Admin: a one-time reset link for a user (24 hours) |
| GET | `/api/users/me` | Current user |
| GET/POST | `/api/knowledge-bases` | List / create (`{ name, description? }`) |
| PATCH/DELETE | `/api/knowledge-bases/:id` | Owner or ADMIN only |
| GET/PUT | `/api/knowledge-bases/:id/access` | Who can use it: `{ visibility: "all" \| "restricted", memberIds }` (owner or ADMIN) |
| GET/POST | `/api/knowledge-bases/:id/documents` | List / upload (multipart field `files`, max 10) |
| GET | `/api/knowledge-bases/:id/report?days=30` | Usage report: most used documents, questions it could not answer, 👎 answers (owner or ADMIN) |
| GET/POST | `/api/knowledge-bases/:id/faqs` | FAQ written in the app: list / add `{ question, answer }` |
| PATCH/DELETE | `/api/knowledge-bases/:id/faqs/:faqId` | Edit / delete a FAQ entry |
| POST | `/api/knowledge-bases/:id/urls` | Import a web page / online PDF by link (`{ url }`), or the whole website (`{ url, crawl: true, maxPages? }`) |
| GET | `/api/knowledge-bases/:id/crawl` | Progress of the website import |
| GET | `/api/knowledge-bases/:id/search?q=` | Debug: which chunks match a question |
| PATCH | `/api/documents/:id` | Version and dates of a knowledge-base document (`{ version, effectiveDate, validUntil }`) |
| DELETE | `/api/documents/:id` | Delete a document |
| POST | `/api/documents/:id/reprocess` | Re-index a document (website pages are downloaded again) |
| GET/POST | `/api/chat/sessions` | List / create (`{ knowledgeBaseId? }`) |
| PATCH/DELETE | `/api/chat/sessions/:id` | Change title / knowledge base, delete |
| GET/POST | `/api/chat/sessions/:id/messages` | History / send `{ content, images?, documents?, stream? }` (SSE when `stream: true`) |
| POST | `/api/chat/sessions/:id/files` | Attach files to a chat (multipart `files`, max 5); returns ids for `documents` |
| GET | `/api/chat/sessions/:id/attachments/:file` | Download an attached image/file (owner only) |

## Settings (`backend/.env`)

| Variable | Default | Meaning |
|---|---|---|
| `GROQ_MODEL` | `openai/gpt-oss-120b` | Main chat model |
| `GROQ_FALLBACK_MODEL` | `openai/gpt-oss-20b` | Used automatically when the main model hits its rate limit |
| `FALLBACK_API_URL` / `FALLBACK_API_KEY` / `FALLBACK_MODEL` | empty | Backup AI provider (any OpenAI-compatible API: Google Gemini, OpenRouter, Ollama). Used automatically when every Groq model is rate-limited or Groq is down. `npm run ai:models` lists the provider's models |
| `FALLBACK_VISION` | `true` | Whether the backup model can read images |
| `WEB_SEARCH` | `true` | Built-in web search for general chats (Wikipedia + Bing News + Google News + DuckDuckGo, no API key, few tokens). A small model decides when to search; results go into the prompt with clickable sources |
| `VERIFIED_MIN_SCORE` | `0.87` | How similar a question must be to a verified question for its answer to be offered to the model |
| `GROQ_WEB_SEARCH` | `true` | Fallback: Groq's own browser_search (gpt-oss only, 20k–77k tokens per answer), used only when the built-in search finds nothing |
| `GROQ_VISION_MODEL` | `qwen/qwen3.8-27b` | Images in chat and OCR of scanned PDFs (empty = off) |
| `QUERY_REWRITE_MODEL` | `openai/gpt-oss-20b` | Rewrites questions for retrieval (empty = off) |
| `RAG_TOP_K` | `6` | Max chunks sent to the model |
| `RAG_MIN_SCORE` | `0.78` | Minimum similarity for a chunk to count |
| `DOC_STALE_MONTHS` | `24` | Knowledge-base documents older than this (effective date, or the year in the file name) get a "may be outdated" warning. `0` = never |
| `RERANK_MODEL` | `mixedbread-ai/mxbai-rerank-xsmall-v1` | Local reranker for document search (downloaded once, ~70 MB; empty = off) |
| `RERANK_CANDIDATES` | `12` | How many search results the reranker reads |
| `FACT_CHECK` | `true` | Self-check of numbers/dates/names in sourced answers (one small extra AI call when needed) |
| `ANSWER_CACHE` / `ANSWER_CACHE_HOURS` | `true` / `24` | Reuse answers to repeated standalone questions (web-based answers: 30 minutes) |
| `FALLBACK_HELPER_MODEL` | empty | Backup model for small jobs (search planning, fact check); empty = `FALLBACK_MODEL`. E.g. `FALLBACK_MODEL=gemini-3.8-flash` for answers and `FALLBACK_HELPER_MODEL=gemini-3.5-flash-lite` (fast) for helpers |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | empty / `587` / `false` | Mail server for "Forgot password" e-mails (Gmail: `smtp.gmail.com`, an App Password). Empty: requests go to the admins |
| `APP_URL` | empty | The address users open the app at (e.g. `https://chat.example.com`); needed for e-mailed links |
| `RESET_LINK_MINUTES` | `30` | How long an e-mailed reset link works |
| `USER_DAILY_LIMIT` | `50` | Questions per user per day (IST), so one user cannot use up the AI quota; `0` = no limit. Admins have no limit and can set a different limit per user. Users see how many are left under the message box |
| `AUTO_EVAL` / `AUTO_EVAL_HOUR` / `AUTO_EVAL_CASES` | `true` / `2` / `15` | Nightly quality check (Admin → Quality) |
| `HELPER_RESERVE` | `15` | When the helper model has this many requests left today, helper jobs move to the backup provider |
| `MAX_UPLOAD_MB` | `25` | Per-file upload limit |
