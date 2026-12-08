FROM python:3.12-slim
WORKDIR /app
RUN pip install --no-cache-dir docker==7.1.0 pymongo==4.10.1
COPY monitor.py .
CMD ["python", "-u", "monitor.py"]
