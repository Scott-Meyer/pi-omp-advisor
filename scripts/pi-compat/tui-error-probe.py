# A failing advisor review in the real TUI: the error must not be drawn over the
# editor, the footer must carry the mark, and /advisor status must explain it.
import os, sys, time, re, subprocess, tempfile, json, pexpect
repo, here = sys.argv[1], sys.argv[2]
W = tempfile.mkdtemp(prefix="pi-tui-err.")
home = f"{W}/home"; agent = f"{home}/.pi/agent"; os.makedirs(agent); os.makedirs(f"{W}/proj")
port = 42000 + os.getpid() % 2000
env = dict(os.environ, HOME=home, PI_CODING_AGENT_DIR=agent, PORT=str(port), REQUEST_LOG=f"{W}/req.jsonl", ADVISOR_FAIL="1", TERM="xterm-256color")
server = subprocess.Popen(["node", f"{here}/fake-openai-server.mjs"], env=env); time.sleep(0.5)
json.dump({"providers":{"fake":{"baseUrl":f"http://127.0.0.1:{port}/v1","api":"openai-completions","apiKey":"x","models":[{"id":"fake"}]}}}, open(f"{agent}/models.json","w"))
json.dump({"defaultProvider":"fake","defaultModel":"fake","packages":[repo]}, open(f"{agent}/settings.json","w"))
child = pexpect.spawn("pi", ["--provider","fake","--model","fake"], cwd=f"{W}/proj", env=env, encoding="utf-8", dimensions=(40,140), timeout=30)
log = []
def pump(sec):
    end = time.time()+sec
    while time.time() < end:
        try: log.append(child.read_nonblocking(65536, timeout=0.3))
        except pexpect.TIMEOUT: pass
        except pexpect.EOF: break
pump(4); child.send("hello there"); time.sleep(0.3); child.send("\r"); pump(12)
before_status = len("".join(log))
child.send("/advisor status"); time.sleep(0.5); child.send("\r"); time.sleep(0.5); child.send("\r"); pump(3)  # first Enter accepts the completion
child.sendcontrol("c"); pump(0.5); child.sendcontrol("c"); pump(1); child.close(force=True); server.kill()
raw = "".join(log)
open(f"{W}/tty.raw","w").write(raw)
strip = lambda t: re.sub(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[()][A-Z0-9]", "", t)
turn, status = strip(raw[:before_status]), strip(raw[before_status:])
spilled = "[pi-omp-advisor]" in turn or "ADVISOR-PROVIDER-DOWN" in turn
marked = "advisor: fake ON ⚠" in turn
explained = "ADVISOR-PROVIDER-DOWN" in status.replace("\n", "").replace(" ", "") or "ADVISOR-PROVIDER-DOWN" in status
print(f"{'ok  ' if not spilled else 'FAIL'} advisor failure is not written over the TUI")
print(f"{'ok  ' if marked else 'FAIL'} footer shows the error mark")
print(f"{'ok  ' if explained else 'FAIL'} /advisor status shows the error")
sys.exit(0 if (not spilled and marked and explained) else 1)
