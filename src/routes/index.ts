import { Router, type IRouter } from "express";
import healthRouter from "./health";
import authRouter from "./auth";
import binanceRouter from "./binance";
import marketsRouter from "./markets";
import i18nRouter from "./i18n";
import commentaryRouter from "./commentary";
import chatRouter from "./chat";
import indicatorsRouter from "./indicators";
import engineRouter from "./engine";

const router: IRouter = Router();

router.use(healthRouter);
router.use("/auth", authRouter);
router.use("/binance", binanceRouter);
router.use("/markets", marketsRouter);
router.use("/i18n", i18nRouter);
router.use("/commentary", commentaryRouter);
router.use("/chat", chatRouter);
router.use("/indicators", indicatorsRouter);
router.use("/engine", engineRouter);

export default router;
