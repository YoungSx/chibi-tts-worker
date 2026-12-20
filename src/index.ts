import { handleRequest, type Env } from './api.ts';
export { TtsEngine } from './durable-object.ts';

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env);
  },
} satisfies ExportedHandler<Env>;
