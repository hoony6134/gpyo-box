import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist", "build-test", "node_modules"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      // 요청 정보가 실수로 로그에 남지 않게 console 사용을 막는다. 허용된 한 곳(errors.ts)만 예외.
      "no-console": "error",
    },
  },
);
