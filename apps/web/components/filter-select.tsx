import { useId } from "react";
import { Label } from "@/components/ui/label";

/** A list filter whose first choice is everything. */
export function FilterSelect<T extends string>({
  label,
  options,
  value,
  onChange,
}: Readonly<{
  label: string;
  options: readonly T[];
  value: T | undefined;
  onChange: (value: T | undefined) => void;
}>) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Label htmlFor={id}>{label}</Label>
      <select
        id={id}
        className="h-8 rounded-lg border bg-popover px-2 text-sm capitalize"
        value={value ?? ""}
        onChange={(event) => onChange(options.find((option) => option === event.target.value))}
      >
        <option value="">All</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </div>
  );
}
