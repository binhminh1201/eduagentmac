FROM python:3.11-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
ENV TP_HOST=0.0.0.0 TP_PORT=8787 TP_DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8787
CMD ["python", "app.py"]
