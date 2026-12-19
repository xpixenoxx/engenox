// The contract package's Go module (24 §6). Generated Go (via `buf generate`) lands in
// generated/go/ and compiles within this module. The service + entity + event + policy
// generated packages are imported by the Go services (perception, action) via this
// module path: `github.com/engenox/contracts/generated/go/engenox/<ns>/v1`.
//
// `go mod tidy` (after `buf generate`) populates the require block from the generated
// imports (google.golang.org/protobuf + google.golang.org/grpc for the service stubs).
// The module is added to the workspace go.work by T11.
//
// Cites: 24 §6 (generated-artifact discipline); ADR-0001 (the Go stack pin); T02.

module github.com/engenox/contracts

go 1.26.0

require (
	connectrpc.com/connect v1.20.0
	google.golang.org/grpc v1.86.0
	google.golang.org/protobuf v1.36.12
)

require (
	golang.org/x/net v0.65.0 // indirect
	golang.org/x/sys v0.51.0 // indirect
	golang.org/x/text v0.45.0 // indirect
	google.golang.org/genproto/googleapis/rpc v0.0.0-20260921155816-b14227669459 // indirect
)
