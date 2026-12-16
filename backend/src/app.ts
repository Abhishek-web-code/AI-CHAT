import path from "path";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import swaggerUi from "swagger-ui-express";
import { openapiSpec } from "./docs/openapi";
import morgan from "morgan";
import { env } from "./config/env";
import healthRoutes from "./routes/health.routes";
import authRoutes from "./modules/auth/auth.routes";
import userRoutes from "./modules/users/users.routes";
import chatbotRoutes from "./modules/chatbot/chatbot.routes";
import knowledgeBaseRoutes from "./modules/knowledge-base/knowledge-base.routes";
import documentRoutes from "./modules/documents/documents.routes";
import verifiedRoutes from "./modules/verified/verified.routes";
import adminRoutes from "./modules/admin/admin.routes";
import mediaRoutes from "./modules/media/media.routes";
import { errorHandler, notFoundHandler } from "./middlewares/error.middleware";

const app = express();

// No HTTPS yet, so don't force-upgrade requests.
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        upgradeInsecureRequests: null,
        // chat images are fetched with the auth token and shown via blob: URLs
        // + news thumbnails (Bing) and Wikipedia photos for people/places in answers
        imgSrc: ["'self'", "data:", "blob:", "https://upload.wikimedia.org", "https://thumb.wikimedia.org", "https://www.bing.com", "https://th.bing.com"],
      },
    },
  }),
);
app.use(cors({ origin: env.CORS_ORIGIN === "*" ? true : env.CORS_ORIGIN.split(","), credentials: true }));
app.use(express.json({ limit: "25mb" })); // room for up to 4 pasted images
app.use(express.urlencoded({ extended: true }));
app.use(morgan(env.NODE_ENV === "development" ? "dev" : "combined"));

// Serve the web UI from ../frontend
app.use(express.static(path.resolve(__dirname, "../../frontend")));
// KaTeX (math rendering) served locally: CSP blocks CDNs
app.use("/vendor/katex", express.static(path.dirname(require.resolve("katex/dist/katex.min.js")), { maxAge: "7d" }));

app.get("/api", (_req, res) => {
  res.json({ name: "AI Training Platform API", version: "1.0.0", docs: "/api/docs", openapi: "/api/docs.json" });
});

// API documentation (Swagger UI)
app.get("/api/docs.json", (_req, res) => res.json(openapiSpec));
app.use(
  "/api/docs",
  swaggerUi.serve,
  swaggerUi.setup(openapiSpec, {
    customSiteTitle: "AI Training Platform API",
    swaggerOptions: { persistAuthorization: true, docExpansion: "list", tryItOutEnabled: true, validatorUrl: null },
  }),
);

app.use("/api/health", healthRoutes);
app.use("/api/auth", authRoutes);
app.use("/api/users", userRoutes);
app.use("/api/chat", chatbotRoutes);
app.use("/api/knowledge-bases", knowledgeBaseRoutes);
app.use("/api/verified-answers", verifiedRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/media", mediaRoutes);
app.use("/api/documents", documentRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
