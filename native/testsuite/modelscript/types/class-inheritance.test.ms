// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests single class inheritance (`extends`), `super(...)`, inherited fields/methods, `protected`, and upcasting.

class Animal {
  public age: i32;
  protected energy: i32;

  constructor(age: i32, energy: i32) {
    this.age = age;
    this.energy = energy;
  }

  public getAge(): i32 {
    return this.age;
  }

  protected readEnergy(): i32 {
    return this.energy;
  }
}

class Dog extends Animal {
  public barkCount: i32;

  constructor(age: i32, energy: i32, barks: i32) {
    super(age, energy);
    this.barkCount = barks;
  }

  public score(): i32 {
    return this.getAge() + this.readEnergy() + this.energy + this.barkCount;
  }
}

function animalAge(a: Animal): i32 {
  return a.getAge() + a.age;
}

export function test_class_inheritance(): i32 {
  let d = new Dog(5, 10, 3);
  if (d.age != 5) return 1;
  if (d.getAge() != 5) return 2;
  // 5 + 10 + 10 + 3 = 28
  if (d.score() != 28) return 3;
  // Upcasting Dog -> Animal
  if (animalAge(d) != 10) return 4;
  return 0;
}
