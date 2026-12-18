FROM locustio/locust:2.32.2
WORKDIR /sim
COPY locust-runner/sim_server.py ./sim_server.py
ENTRYPOINT ["python3", "/sim/sim_server.py"]

