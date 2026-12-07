import bubbleSort from "./bubble-sort.python.json";
import factorial from "./factorial.javascript.json";
import binarySearch from "./binary-search.java.json";

export type Example = { label: string; code: string; lesson: unknown };

export const examples: Example[] = [
  {
    label: "Python · bubble sort",
    lesson: bubbleSort,
    code: `def bubble_sort(items):
    n = len(items)
    for i in range(n - 1):
        for j in range(n - 1 - i):
            if items[j] > items[j + 1]:
                items[j], items[j + 1] = items[j + 1], items[j]
    return items

print(bubble_sort([5, 2, 4, 1]))
`,
  },
  {
    label: "JavaScript · recursion",
    lesson: factorial,
    code: `function factorial(n) {
  if (n <= 1) {
    return 1;
  }
  return n * factorial(n - 1);
}

console.log(factorial(4));
`,
  },
  {
    label: "Java · binary search",
    lesson: binarySearch,
    code: `public class Search {
    static int binarySearch(int[] arr, int target) {
        int low = 0;
        int high = arr.length - 1;
        while (low <= high) {
            int mid = (low + high) / 2;
            if (arr[mid] == target) {
                return mid;
            } else if (arr[mid] < target) {
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        return -1;
    }

    public static void main(String[] args) {
        int[] nums = {2, 5, 8, 12, 16, 23, 38, 56, 72, 91};
        System.out.println(binarySearch(nums, 23));
    }
}
`,
  },
];
