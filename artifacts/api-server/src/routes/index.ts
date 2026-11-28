import { Router, type IRouter } from "express";
import healthRouter from "./health";
import authRouter from "./auth";
import commentaryRouter from "./commentary";

const router: IRouter = Router();

router.use(healthRouter);
router.use(authRouter);
router.use(commentaryRouter);

export default router;
