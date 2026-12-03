FROM alpine:3
RUN apk add --no-cache openssh-client python3
COPY pull.py /opt/pull.py
ENTRYPOINT ["python3", "-u", "/opt/pull.py"]
