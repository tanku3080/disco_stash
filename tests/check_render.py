"""Verify invariants on actual Helm output. Do not print manifests or keys."""
import sys
from pathlib import Path

import yaml

with Path(sys.argv[1]).open() as stream:
    docs = [d for d in yaml.safe_load_all(stream) if d]
routes = {}
for doc in docs:
    if doc["kind"] != "Ingress":
        continue
    spec = doc["spec"]
    assert all(t["secretName"] == "disco-tls" for t in spec["tls"])
    for rule in spec["rules"]:
        routes.setdefault(rule["host"], {}).update({
            p["path"]: p["backend"]["service"]["port"] for p in rule["http"]["paths"]
        })
assert set(routes) == {"disco.test", "matrix.disco.test", "chat.disco.test",
                       "account.disco.test", "mrtc.disco.test"}, sorted(routes)
for path in ("/_matrix/federation", "/_matrix/key", "/_synapse/admin"):
    port = routes["matrix.disco.test"][path]
    assert port.get("name") == "haproxy-403" or port.get("number") == 8009

# Both the pre-install configuration check and normal processes must import the module.
workloads = set()
for doc in docs:
    if doc["kind"] not in {"Job", "StatefulSet", "Deployment"}:
        continue
    spec = doc["spec"]["template"]["spec"]
    for c in spec["containers"]:
        if c["name"] != "synapse":
            continue
        workloads.add(doc["kind"])
        assert any(v.get("configMap", {}).get("name") == sys.argv[2] for v in spec["volumes"])
        assert any(m["mountPath"] == "/opt/disco" and m["readOnly"] for m in c["volumeMounts"])
        assert {"name": "PYTHONPATH", "value": "/opt/disco"} in c["env"]
assert {"Job", "StatefulSet"} <= workloads, workloads
print("Verified 5 TLS hosts, blocked routes and Synapse policy mounts.")
