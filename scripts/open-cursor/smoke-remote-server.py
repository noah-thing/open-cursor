# Runs on the machine a remote window connects to: hands out the OpenCursor server archive and plays a small
# OpenAI compatible model that edits src/math.ts. Usage: smoke-remote-server.py <port> [server.tar.gz]
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ARCHIVE = sys.argv[2] if len(sys.argv) > 2 else None
INLINE = 'export function add(a: number, b: number) {\n  return b + a;\n}'
CUBE = '\nexport function cube(n: number) {\n  return n * n * n;\n}\n'


def edit_call(tools):
    """The arguments for whichever file writing tool the agent offers."""
    tool = next(t['function'] for t in tools if t['function']['name'] == 'edit_file')
    values = {'path': 'src/math.ts', 'old_string': '  return a + b;\n}\n', 'new_string': '  return a + b;\n}\n' + CUBE}
    return tool['name'], {k: v for k, v in values.items() if k in tool['parameters']['properties']}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, kind, body):
        self.send_response(200)
        self.send_header('content-type', kind)
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.endswith('/models'):
            return self.reply('application/json', json.dumps({'data': [{'id': 'probe-1', 'object': 'model'}]}).encode())
        if ARCHIVE and self.path.endswith('.tar.gz'):
            print('archive requested', self.path, flush=True)
            with open(ARCHIVE, 'rb') as f:
                return self.reply('application/gzip', f.read())
        self.send_error(404)

    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers['content-length'])))
        messages, tools = request['messages'], request.get('tools') or []
        asked = json.dumps([m for m in messages if m['role'] == 'user'])
        if not tools:
            delta = {'role': 'assistant', 'content': INLINE if 'inline-probe' in asked else 'Probe chat'}
        elif any(m['role'] == 'tool' for m in messages) or 'drop-probe' in asked:
            print('dropped file reached the model:', 'dropped-content-42' in asked, flush=True)
            delta = {'role': 'assistant', 'content': 'Done.'}
        else:
            name, arguments = edit_call(tools)
            delta = {'role': 'assistant', 'tool_calls': [{'index': 0, 'id': 'c1', 'type': 'function', 'function': {'name': name, 'arguments': json.dumps(arguments)}}]}
        finish = 'tool_calls' if 'tool_calls' in delta else 'stop'
        chunks = [{'index': 0, 'delta': delta, 'finish_reason': None}, {'index': 0, 'delta': {}, 'finish_reason': finish}]
        lines = [json.dumps({'id': 'x', 'object': 'chat.completion.chunk', 'model': 'probe-1', 'choices': [c]}) for c in chunks]
        self.reply('text/event-stream', ''.join(f'data: {line}\n\n' for line in [*lines, '[DONE]']).encode())


ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()
