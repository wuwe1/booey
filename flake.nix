{
  description = "booey";
  inputs.nixpkgs.url = "github:NixOS/nixpkgs/7dcdd87373d72e7a2173e4db02e20d3d7f495cfd";
  outputs =
    { nixpkgs, ... }:
    {
      # What working on booey needs, loaded by direnv on cd (.envrc); nothing of it is global.
      devShells = nixpkgs.lib.genAttrs [ "aarch64-darwin" "x86_64-linux" ] (
        system:
        let
          pkgs = nixpkgs.legacyPackages.${system};
        in
        {
          default = pkgs.mkShell {
            # package.json engines: node >=22.18 (type stripping runs the .ts directly)
            packages = [ pkgs.nodejs_24 ];
          };
        }
      );
    };
}
