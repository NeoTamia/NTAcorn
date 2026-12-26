import {
  AcceptedSchema,
  CreateNotificationChannelSchema,
  CreateNotificationRuleSchema,
  NotificationChannelListSchema,
  NotificationChannelParamsSchema,
  NotificationChannelSchema,
  NotificationRuleListSchema,
  NotificationRuleParamsSchema,
  NotificationRuleSchema,
  NotificationTestResultSchema,
  ProjectParamsSchema,
  UpdateNotificationChannelSchema,
  UpdateNotificationRuleSchema,
  type Authenticator,
} from "@neotamia/ntacorn-contracts";
import { Elysia } from "elysia";
import { principalPlugin, requirePrincipal } from "../auth/principal";
import { responses } from "../routes/responses";
import type { NotificationService } from "./service";

/** Notification channels and rules (lot AC, M5-H). Behind the guard of routes/v1.ts. */
export function notificationRoutes({
  authenticator,
  notifications,
}: {
  authenticator: Authenticator;
  notifications: NotificationService;
}) {
  return new Elysia({ name: "api-v1-notifications" })
    .use(principalPlugin(authenticator))
    .get("/notification-channels", { response: responses({ 200: NotificationChannelListSchema }) }, ({ principal }) =>
      notifications.channels(requirePrincipal(principal))
    )
    .post(
      "/notification-channels",
      { body: CreateNotificationChannelSchema, response: responses({ 201: NotificationChannelSchema }) },
      async ({ principal, body, status }) =>
        status(201, await notifications.createChannel(requirePrincipal(principal), body))
    )
    .get(
      "/notification-channels/:channelId",
      { params: NotificationChannelParamsSchema, response: responses({ 200: NotificationChannelSchema }) },
      ({ principal, params }) => notifications.channel(requirePrincipal(principal), params.channelId)
    )
    .patch(
      "/notification-channels/:channelId",
      {
        params: NotificationChannelParamsSchema,
        body: UpdateNotificationChannelSchema,
        response: responses({ 200: NotificationChannelSchema }),
      },
      ({ principal, params, body }) => notifications.updateChannel(requirePrincipal(principal), params.channelId, body)
    )
    .delete(
      "/notification-channels/:channelId",
      { params: NotificationChannelParamsSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ principal, params, status }) =>
        status(202, await notifications.removeChannel(requirePrincipal(principal), params.channelId))
    )
    .post(
      "/notification-channels/:channelId/test",
      { params: NotificationChannelParamsSchema, response: responses({ 200: NotificationTestResultSchema }) },
      ({ principal, params }) => notifications.testChannel(requirePrincipal(principal), params.channelId)
    )
    .get("/notification-rules", { response: responses({ 200: NotificationRuleListSchema }) }, ({ principal }) =>
      notifications.rules(requirePrincipal(principal))
    )
    .post(
      "/notification-rules",
      { body: CreateNotificationRuleSchema, response: responses({ 201: NotificationRuleSchema }) },
      async ({ principal, body, status }) =>
        status(201, await notifications.createRule(requirePrincipal(principal), undefined, body))
    )
    .get(
      "/projects/:projectId/notification-rules",
      { params: ProjectParamsSchema, response: responses({ 200: NotificationRuleListSchema }) },
      ({ principal, params }) => notifications.rules(requirePrincipal(principal), params.projectId)
    )
    .post(
      "/projects/:projectId/notification-rules",
      {
        params: ProjectParamsSchema,
        body: CreateNotificationRuleSchema,
        response: responses({ 201: NotificationRuleSchema }),
      },
      async ({ principal, params, body, status }) =>
        status(201, await notifications.createRule(requirePrincipal(principal), params.projectId, body))
    )
    .patch(
      "/notification-rules/:ruleId",
      {
        params: NotificationRuleParamsSchema,
        body: UpdateNotificationRuleSchema,
        response: responses({ 200: NotificationRuleSchema }),
      },
      ({ principal, params, body }) => notifications.updateRule(requirePrincipal(principal), params.ruleId, body)
    )
    .delete(
      "/notification-rules/:ruleId",
      { params: NotificationRuleParamsSchema, response: responses({ 202: AcceptedSchema }) },
      async ({ principal, params, status }) =>
        status(202, await notifications.removeRule(requirePrincipal(principal), params.ruleId))
    );
}
