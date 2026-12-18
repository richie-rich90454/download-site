import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";

/*
 * Probe endpoints, and only that.
 *
 * They used to return the full health object - uptime, cache state, free disk bytes and the
 * threshold they are compared against. A probe needs a status and a status code; the rest is
 * free reconnaissance for anyone who can reach the port. The detailed view lives at
 * /admin/health, behind the admin key.
 */
const healthSummarySchema = {
    type: "object",
    properties: {
        status: { type: "string" }
    }
};

const livenessSchema = {
    type: "object",
    properties: {
        live: { type: "boolean" }
    }
};

const readinessSchema = {
    type: "object",
    properties: {
        ready: { type: "boolean" }
    }
};

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
    app.get(
        "/health",
        {
            schema: {
                tags: ["Health"],
                description: "Overall health status",
                response: {
                    200: healthSummarySchema
                }
            }
        },
        function (request: FastifyRequest, reply: FastifyReply) {
            const services = app.services;
            reply.send({ status: services.health.isReady() ? "healthy" : "unhealthy" });
        }
    );

    app.get(
        "/health/ready",
        {
            schema: {
                tags: ["Health"],
                description: "Readiness probe",
                response: {
                    200: readinessSchema,
                    503: readinessSchema
                }
            }
        },
        function (request: FastifyRequest, reply: FastifyReply) {
            const services = app.services;
            const ready = services.health.isReady();
            reply.status(ready ? 200 : 503).send({ ready: ready });
        }
    );

    app.get(
        "/health/live",
        {
            schema: {
                tags: ["Health"],
                description: "Liveness probe",
                response: {
                    200: livenessSchema
                }
            }
        },
        function (request: FastifyRequest, reply: FastifyReply) {
            const services = app.services;
            reply.status(200).send({ live: services.health.isLive() });
        }
    );
}
