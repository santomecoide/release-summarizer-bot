@echo off
curl -X POST http://localhost:3000/webhook -H "Content-Type: application/json" -d "{}"
pause
