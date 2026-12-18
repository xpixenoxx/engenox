module github.com/engenox/perception

go 1.25.0

require (
	connectrpc.com/connect v1.20.0
	github.com/engenox/contracts v0.0.0
	github.com/engenox/kg v0.0.0
	golang.org/x/net v0.29.0
	google.golang.org/protobuf v1.36.11
)

require (
	github.com/google/uuid v1.6.0 // indirect
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/pgx/v5 v5.7.2 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	golang.org/x/crypto v0.31.0 // indirect
	golang.org/x/sync v0.10.0 // indirect
	golang.org/x/sys v0.28.0 // indirect
	golang.org/x/text v0.21.0 // indirect
	google.golang.org/genproto/googleapis/rpc v0.0.0-20240903143218-8af14fe29dc1 // indirect
	google.golang.org/grpc v1.68.0 // indirect
)

replace (
	github.com/engenox/contracts => ../../pkg/contracts
	github.com/engenox/kg => ../../libs/kg/go
)
