import { Router } from "express";
import { validateBody } from "../../middlewares/validate.middleware";
import { requireAuth } from "../../middlewares/auth.middleware";
import { changePasswordSchema, forgotPasswordSchema, loginSchema, registerSchema, resetTokenSchema, resetWithTokenSchema } from "./auth.schema";
import * as ctrl from "./auth.controller";

const router = Router();

router.post("/register", validateBody(registerSchema), ctrl.register);
router.post("/login", validateBody(loginSchema), ctrl.login);
router.post("/change-password", requireAuth, validateBody(changePasswordSchema), ctrl.changePassword);
// Forgot password: ask for a link, check a link, set the new password with it.
router.post("/forgot-password", validateBody(forgotPasswordSchema), ctrl.forgotPassword);
router.post("/reset-password/check", validateBody(resetTokenSchema), ctrl.checkResetToken);
router.post("/reset-password", validateBody(resetWithTokenSchema), ctrl.resetPassword);

export default router;
