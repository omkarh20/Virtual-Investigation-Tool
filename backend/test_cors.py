import requests

res = requests.options("http://127.0.0.1:8000/jobs/ply_e482ac46/vr-assets/background.ply", headers={
    "Origin": "http://localhost:5173",
    "Access-Control-Request-Method": "GET"
})
print("OPTIONS Status:", res.status_code)
print("OPTIONS Headers:", res.headers)

res2 = requests.get("http://127.0.0.1:8000/jobs/ply_e482ac46/vr-assets/background.ply", headers={
    "Origin": "http://localhost:5173"
})
print("GET Headers:", res2.headers)
