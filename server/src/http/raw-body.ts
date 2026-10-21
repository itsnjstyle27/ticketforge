import type { FastifyInstance } from "fastify";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

/**
 * Keep the exact request bytes alongside the parsed JSON.
 *
 * Webhook signatures are an HMAC over the raw body. JSON.parse followed by JSON.stringify reorders
 * keys and normalises whitespace, so a re-serialised body hashes differently and every signature
 * "fails", with an error that points at the secret rather than the serialisation. Parsing still goes
 * through Fastify's own parser, which strips __proto__ / constructor poisoning.
 */
export function registerRawBodyJsonParser(app: FastifyInstance) {
  const parseJson = app.getDefaultJsonParser("error", "remove");
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    const buffer = body as Buffer;
    request.rawBody = buffer;
    if (buffer.length === 0) {
      done(null, undefined);
      return;
    }
    parseJson(request, buffer.toString("utf8"), done);
  });
}
