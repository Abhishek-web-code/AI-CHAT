import { Router } from "express";
import { validateBody } from "../../middlewares/validate.middleware";
import { requireAuth } from "../../middlewares/auth.middleware";
import { changePasswordSchema, loginSchema, registerSchema } from "./auth.schema";
import * as ctrl from "./auth.controller";

const router = Router();

router.post("/register", validateBody(registerSchema), ctrl.register);
router.post("/login", validateBody(loginSchema), ctrl.login);
router.post("/change-password", requireAuth, validateBody(changePasswordSchema), ctrl.changePassword);

export default router;
