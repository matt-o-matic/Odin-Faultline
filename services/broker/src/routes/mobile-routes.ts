import {
  MobileDeviceRegistrationRequestSchema,
  MobileDeviceRegistrationViewSchema,
} from "@faultline/contracts";
import { MobileRegistrationOwnershipError } from "../store-control.js";
import type { BrokerRouteContext } from "./route-context.js";

export function registerMobileRoutes(
  context: BrokerRouteContext,
): void {
  const {
    app,
    store,
    portalAuth,
    requirePortalPermission,
    requirePortalMutation,
  } = context;

  app.get(
    "/api/mobile/devices",
    { preHandler: requirePortalPermission("notifications:manage") },
    async (request) => {
      const session = portalAuth.session(request)!;
      const registrations = await store.listMobileDevices(
        session.organizationId,
        session.roles.includes("tenant-admin")
          ? undefined
          : session.userId,
      );
      return registrations.map((registration) =>
        publicMobileRegistration(registration));
    },
  );

  app.post(
    "/api/mobile/devices",
    { preHandler: requirePortalMutation("notifications:manage") },
    async (request, reply) => {
      const parsed = MobileDeviceRegistrationRequestSchema.safeParse(
        request.body,
      );
      if (!parsed.success) {
        return reply.code(400).send({
          error: "Invalid mobile device registration",
          issues: parsed.error.issues,
        });
      }
      const session = portalAuth.session(request)!;
      try {
        const registration = await store.registerMobileDevice(
          session.organizationId,
          session.userId,
          parsed.data,
          session.userId,
        );
        return reply.code(201).send(
          publicMobileRegistration(registration),
        );
      } catch (error) {
        if (error instanceof MobileRegistrationOwnershipError) {
          return reply.code(409).send({
            error:
              "Mobile installation is already registered to another tenant identity",
          });
        }
        throw error;
      }
    },
  );

  app.delete<{ Params: { id: string } }>(
    "/api/mobile/devices/:id",
    { preHandler: requirePortalMutation("notifications:manage") },
    async (request, reply) => {
      const session = portalAuth.session(request)!;
      const removed = await store.removeMobileDevice(
        session.organizationId,
        request.params.id,
        session.userId,
        session.userId,
        session.roles.includes("tenant-admin"),
      );
      return removed
        ? reply.code(204).send()
        : reply.code(404).send({
            error: "Mobile device not found",
          });
    },
  );
}

function publicMobileRegistration(
  registration: {
    pushToken: string;
  } & Record<string, unknown>,
) {
  const {
    pushToken: _pushToken,
    ...view
  } = registration;
  return MobileDeviceRegistrationViewSchema.parse(view);
}
