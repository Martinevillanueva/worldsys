# Guía de levantamiento local

## 1) Generar el archivo de entrada

Desde la carpeta data-generator:

1. Instalar dependencias:
   - npm install
2. Generar el archivo:
   - npx ts-node src/generateFile.ts

El archivo se va a crear en:
- data-generator/challenge/input/CLIENTES_IN_0425.dat

## 2) Levantar SQL Server y el servicio

En la raíz del repo:

- docker compose up --build

Esto levanta:
- SQL Server en 1433
- El servicio en 3000

## 3) Crear base y tabla (opcional)

El servicio crea automáticamente la base y la tabla si AUTO_INIT=true. Si preferís hacerlo manualmente:

1. Crear la base:
   - docker compose exec sqlserver /opt/mssql-tools/bin/sqlcmd -S localhost -U sa -P YourStrong!Passw0rd -i /sql/create_database.sql
2. Crear la tabla:
   - docker compose exec sqlserver /opt/mssql-tools/bin/sqlcmd -S localhost -U sa -P YourStrong!Passw0rd -d challenge -i /sql/create_table.sql


## 4) Verificar el estado

- GET http://localhost:3000/health

## 5) Reprocesar manualmente

- POST http://localhost:3000/ingest

## 6) Detener procesamiento

- POST http://localhost:3000/stop

## Notas

- El servicio procesa el archivo en streaming para minimizar memoria.
- El endpoint /health responde durante el procesamiento.
- Ajustes clave vía variables de entorno en ingestion-service/.env.example.
