import { handleRequest, type Env } from './api.ts';
export { TtsEngine } from './durable-object.ts';

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
